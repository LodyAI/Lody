import { describe, expect, it } from 'vitest';
import {
  alignSplitPairInTabOrder,
  formatDetachedPanelWindowTitle,
  getEffectiveSidePanelTabSplit,
  orderSidePanelTabs,
  parseSidePanelTabId,
  reconcileSidePanelTabOrder,
  renameSidePanelTabIdInOrder,
  reorderSidePanelTabIds,
  resolveSidePanelDropIntent,
  type SidePanelTabSlotSpan,
} from '../src/components/sessions/side-panel';

describe('side-panel pure model invariants', () => {
  it('rejects suffixed singleton IDs while accepting bare and suffixed multi-instance IDs', () => {
    expect(parseSidePanelTabId('files:duplicate')).toBeNull();
    expect(parseSidePanelTabId('changes:1')).toBeNull();
    expect(parseSidePanelTabId('browser:')).toBeNull();
    expect(parseSidePanelTabId('browser')).toEqual({
      category: 'multi',
      kind: 'browser',
      id: 'browser',
      instanceToken: null,
    });
    expect(parseSidePanelTabId('ios-simulator:18')).toEqual({
      category: 'multi',
      kind: 'ios-simulator',
      id: 'ios-simulator:18',
      instanceToken: '18',
    });
  });

  it('orders mixed kinds freely, preserves detached slots, and keeps split pairs atomic across reorders', () => {
    const ordered = orderSidePanelTabs(
      [
        { id: 'files' },
        { id: 'browser:1' },
        { id: 'file:a.ts' },
        { id: 'ios-simulator:17' },
        { id: 'ios-simulator:18' },
      ],
      ['file:a.ts', 'ios-simulator:18', 'files']
    );
    expect(ordered.map((tab) => tab.id)).toEqual([
      'file:a.ts',
      'ios-simulator:18',
      'files',
      'browser:1',
      'ios-simulator:17',
    ]);

    const aligned = alignSplitPairInTabOrder(
      ['file:a.ts', 'ios-simulator:18', 'files', 'browser:1', 'ios-simulator:17'],
      ['ios-simulator:18', 'ios-simulator:17']
    );
    expect(aligned).toEqual([
      'file:a.ts',
      'ios-simulator:18',
      'ios-simulator:17',
      'files',
      'browser:1',
    ]);

    // Visual units: [file:a.ts] (0), [ios:18, ios:17] (1), [files] (2), [browser:1] (3).
    expect(
      reorderSidePanelTabIds({
        tabIds: aligned,
        draggedTabId: 'browser:1',
        targetSlotIndex: 1,
        split: ['ios-simulator:18', 'ios-simulator:17'],
      })
    ).toEqual(['file:a.ts', 'browser:1', 'ios-simulator:18', 'ios-simulator:17', 'files']);

    expect(
      reorderSidePanelTabIds({
        tabIds: aligned,
        draggedTabId: 'file:a.ts',
        targetSlotIndex: 3,
        split: ['ios-simulator:18', 'ios-simulator:17'],
      })
    ).toEqual(['ios-simulator:18', 'ios-simulator:17', 'files', 'file:a.ts', 'browser:1']);

    // Reconcile keeps detached tab positions while dropping closed tabs.
    expect(
      reconcileSidePanelTabOrder(
        ['files', 'browser:detached', 'closed', 'file:a.ts'],
        ['files', 'file:a.ts', 'pr'],
        new Set(['browser:detached'])
      )
    ).toEqual(['files', 'browser:detached', 'file:a.ts', 'pr']);

    expect(renameSidePanelTabIdInOrder(['files', 'file:old', 'file:new'], 'file:old', 'file:new')).toEqual(
      ['files', 'file:new']
    );
  });

  it('rejects duplicate, missing, or non-splittable split pairs', () => {
    const ids = ['browser:1', 'browser:2', 'ios-simulator:17', 'ios-simulator:18'];
    expect(getEffectiveSidePanelTabSplit(['browser:1', 'browser:2'], ids)).toBeNull();
    expect(getEffectiveSidePanelTabSplit(['ios-simulator:17', 'ios-simulator:17'], ids)).toBeNull();
    expect(getEffectiveSidePanelTabSplit(['ios-simulator:17', 'android-emulator'], ids)).toBeNull();
    expect(getEffectiveSidePanelTabSplit(['ios-simulator:17', 'ios-simulator:18'], ids)).toEqual([
      'ios-simulator:17',
      'ios-simulator:18',
    ]);
  });

  it('enforces drop-intent precedence: detach > split/swap/unsplit > reorder, and suppresses no-ops', () => {
    const slots: SidePanelTabSlotSpan[] = [
      { slotKind: 'single', id: 'files', kind: 'files', left: 0, right: 100 },
      {
        slotKind: 'single',
        id: 'ios-simulator:17',
        kind: 'ios-simulator',
        left: 106,
        right: 206,
      },
      {
        slotKind: 'single',
        id: 'ios-simulator:18',
        kind: 'ios-simulator',
        left: 212,
        right: 312,
      },
    ];
    const base = {
      barRect: { top: 0, bottom: 40 },
      viewport: { width: 1200, height: 800 },
      detachable: true,
      detachArmed: false,
      splitEnabled: true,
      reorderEnabled: true,
      split: null,
      slots,
      group: null,
    };

    // Inner 56% zone of a splittable tab triggers split; outer edge falls through to reorder.
    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'ios-simulator:17',
        draggedKind: 'ios-simulator',
        pointerX: 255,
        pointerY: 20,
      })
    ).toEqual({ kind: 'split', split: ['ios-simulator:17', 'ios-simulator:18'] });

    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'ios-simulator:17',
        draggedKind: 'ios-simulator',
        pointerX: 308,
        pointerY: 20,
      })
    ).toEqual({ kind: 'reorder', tabId: 'ios-simulator:17', targetSlotIndex: 3 });

    // No-op reorder (dropping onto own boundaries) resolves to null.
    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'files',
        draggedKind: 'files',
        pointerX: 20,
        pointerY: 20,
      })
    ).toBeNull();

    // Detach wins over split/reorder when pulled vertically clear or armed past 28px.
    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'ios-simulator:17',
        draggedKind: 'ios-simulator',
        pointerX: 255,
        pointerY: 110,
      })
    ).toEqual({ kind: 'detach', tabId: 'ios-simulator:17' });

    expect(
      resolveSidePanelDropIntent({
        ...base,
        detachArmed: true,
        draggedTabId: 'files',
        draggedKind: 'files',
        pointerX: 50,
        pointerY: 70,
      })
    ).toEqual({ kind: 'detach', tabId: 'files' });

    // Active split member swaps inside group and unsplits beyond ±16px margin.
    const splitSlots: SidePanelTabSlotSpan[] = [
      { slotKind: 'single', id: 'files', kind: 'files', left: 0, right: 100 },
      {
        slotKind: 'split-group',
        id: 'ios-simulator:17',
        split: ['ios-simulator:17', 'ios-simulator:18'],
        left: 106,
        right: 312,
      },
    ];
    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'ios-simulator:17',
        draggedKind: 'ios-simulator',
        split: ['ios-simulator:17', 'ios-simulator:18'],
        slots: splitSlots,
        group: { left: 106, right: 312 },
        pointerX: 260,
        pointerY: 20,
      })
    ).toEqual({ kind: 'split', split: ['ios-simulator:18', 'ios-simulator:17'] });

    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'ios-simulator:17',
        draggedKind: 'ios-simulator',
        split: ['ios-simulator:17', 'ios-simulator:18'],
        slots: splitSlots,
        group: { left: 106, right: 312 },
        pointerX: 40,
        pointerY: 20,
      })
    ).toEqual({ kind: 'unsplit', tabId: 'ios-simulator:17', targetSlotIndex: 0 });
  });

  it('builds informative deduplicated OS window titles for detached panels', () => {
    expect(
      formatDetachedPanelWindowTitle({
        panelTitle: 'PR',
        detail: '#3789',
        sessionTitle: 'Fix sidebar drag',
        repoName: 'LodyAI/Lody',
      })
    ).toBe('#3789 · PR — Fix sidebar drag · LodyAI/Lody');

    expect(
      formatDetachedPanelWindowTitle({
        panelTitle: 'All Changes',
        detail: 'session-detail.tsx',
        sessionTitle: 'Fix sidebar drag',
        repoName: 'LodyAI/Lody',
      })
    ).toBe('session-detail.tsx · All Changes — Fix sidebar drag · LodyAI/Lody');

    expect(
      formatDetachedPanelWindowTitle({
        panelTitle: 'Fix sidebar drag',
        detail: 'Fix sidebar drag',
        sessionTitle: 'Fix sidebar drag',
        repoName: null,
      })
    ).toBe('Fix sidebar drag');
  });
});
