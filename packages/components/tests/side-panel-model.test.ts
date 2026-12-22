import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineId, SessionId, WorkspaceId } from '@lody/shared';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import {
  readStoredLastActiveTabState,
  writeStoredLastActiveTabState,
} from '../src/lib/session-draft-tabs';
import {
  alignSplitPairInTabOrder,
  getEffectiveSidePanelTabSplit,
  orderSidePanelTabs,
  parseSidePanelTabId,
  reconcileSidePanelTabOrder,
  renameSidePanelTabIdInOrder,
  reorderSidePanelTabIds,
  resolveSidePanelDropIntent,
  workspaceDetachedPanelsStore,
  type SidePanelTabSlotSpan,
  type WorkspaceDetachedPanelPayload,
} from '../src/components/sessions/side-panel';
import {
  buildDevicePreviewCacheKey,
  clearAllDevicePreviewCaches,
  clearDevicePreviewForScope,
  clearDevicePreviewOutsideWorkspace,
  readDevicePreviewSnapshot,
  rememberDevicePreviewSnapshot,
  type DevicePreviewCacheScope,
} from '../src/components/sessions/ios-simulator/device-preview-cache';
import {
  __resetFileViewerViewStateCacheForTests,
  clearFileViewerScrollTop,
  clearFileViewerUnsavedDraft,
  clearFileViewerViewStateOutsideWorkspace,
  getFileViewerViewStateEpoch,
  peekFileViewerUnsavedDraft,
  readFileViewerScrollTop,
  saveFileViewerScrollTop,
  saveFileViewerUnsavedDraft,
} from '../src/components/sessions/side-panel/file-viewer-view-state-cache';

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

    // Unsplitting a member uses the grouped visual slot index (4 visual slots -> index 4 = end).
    expect(
      reorderSidePanelTabIds({
        tabIds: aligned,
        draggedTabId: 'ios-simulator:18',
        targetSlotIndex: 4,
        split: ['ios-simulator:18', 'ios-simulator:17'],
        unsplit: true,
      })
    ).toEqual(['file:a.ts', 'ios-simulator:17', 'files', 'browser:1', 'ios-simulator:18']);

    // Reconcile keeps detached tab positions while dropping closed tabs.
    expect(
      reconcileSidePanelTabOrder(
        ['files', 'browser:detached', 'closed', 'file:a.ts'],
        ['files', 'file:a.ts', 'pr'],
        new Set(['browser:detached'])
      )
    ).toEqual(['files', 'browser:detached', 'file:a.ts', 'pr']);

    expect(
      renameSidePanelTabIdInOrder(['files', 'file:old', 'file:new'], 'file:old', 'file:new')
    ).toEqual(['files', 'file:new']);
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
});

function createFakePopupWindow() {
  const listeners = new Map<string, Set<() => void>>();
  let closed = false;
  let focusCount = 0;
  const popup = {
    get closed() {
      return closed;
    },
    focus() {
      focusCount += 1;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const listener of [...(listeners.get('pagehide') ?? [])]) {
        listener();
      }
    },
    addEventListener(type: string, listener: () => void, options?: { once?: boolean }) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      if (options?.once) {
        const wrapped = () => {
          set!.delete(wrapped);
          listener();
        };
        set.add(wrapped);
      } else {
        set.add(listener);
      }
    },
  };
  return {
    popup: popup as unknown as Window,
    get focusCount() {
      return focusCount;
    },
  };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => (map.has(key) ? (map.get(key) ?? null) : null),
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, String(value)),
  };
}

const WS_A = 'ws-a' as WorkspaceId;
const WS_B = 'ws-b' as WorkspaceId;
const SESSION_A = 'session-a' as SessionId;
const CHILD_SESSION_A = 'session-a-child' as SessionId;
const RUNTIME_A = { workspaceId: WS_A } as unknown as WorkspaceRuntime;
const RUNTIME_B = { workspaceId: WS_B } as unknown as WorkspaceRuntime;

async function openDetached(params: {
  tabId: string;
  payload: WorkspaceDetachedPanelPayload;
  workspaceId?: WorkspaceId;
  runtime?: WorkspaceRuntime;
  rootSessionId?: SessionId;
  subjectSessionId?: SessionId;
  rootLabel?: string;
}) {
  const fake = createFakePopupWindow();
  vi.spyOn(window, 'open').mockReturnValueOnce(fake.popup);
  const opened = await workspaceDetachedPanelsStore.openPanel({
    workspaceId: params.workspaceId ?? WS_A,
    workspaceSlug: params.workspaceId ?? WS_A,
    runtime: params.runtime ?? RUNTIME_A,
    rootSessionId: params.rootSessionId ?? SESSION_A,
    subjectSessionId: params.subjectSessionId ?? params.rootSessionId ?? SESSION_A,
    tabId: params.tabId,
    title: params.rootLabel ?? params.tabId,
    rootLabel: params.rootLabel ?? params.tabId,
    sessionTitle: 'Session A',
    repoName: null,
    payload: params.payload,
  });
  return { fake, opened };
}

describe('workspace-detached panel lifecycle, caches, and scope invariants', () => {
  beforeEach(() => {
    const storage = createMemoryStorage();
    vi.stubGlobal('window', {
      localStorage: storage,
      sessionStorage: createMemoryStorage(),
      open: vi.fn(),
    });
    vi.stubGlobal('localStorage', storage);
    workspaceDetachedPanelsStore.setWorkspaceScope({ workspaceId: WS_A, runtime: RUNTIME_A });
  });

  afterEach(() => {
    workspaceDetachedPanelsStore.__resetForTests();
    __resetFileViewerViewStateCacheForTests();
    clearAllDevicePreviewCaches();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('deduplicates opens, reconciles clean vs dirty off-session OS close, and queues multiple redocks FIFO', async () => {
    writeStoredLastActiveTabState(SESSION_A, {
      sessionTabId: SESSION_A,
      viewerTab: null,
      viewerTabs: [
        { id: 'file:guide.md', type: 'file', filePath: 'guide.md', label: 'guide.md' },
        { id: 'file:draft.md', type: 'file', filePath: 'draft.md', label: 'draft.md' },
      ],
      sidePanel: {
        open: false,
        instances: [],
        tabOrder: ['file:guide.md', 'file:draft.md'],
        activeTabId: null,
        split: null,
      },
    });

    const { fake: guideWin, opened: guideOpened } = await openDetached({
      tabId: 'file:guide.md',
      payload: {
        kind: 'file',
        tab: { id: 'file:guide.md', type: 'file', filePath: 'guide.md', label: 'guide.md' },
      },
    });
    expect(guideOpened).toBe(true);

    // Repeated open focuses existing window without creating a duplicate.
    const dupOpened = await workspaceDetachedPanelsStore.openPanel({
      workspaceId: WS_A,
      workspaceSlug: WS_A,
      runtime: RUNTIME_A,
      rootSessionId: SESSION_A,
      subjectSessionId: SESSION_A,
      tabId: 'file:guide.md',
      title: 'guide.md',
      rootLabel: 'guide.md',
      sessionTitle: 'Session A',
      repoName: null,
      payload: {
        kind: 'file',
        tab: { id: 'file:guide.md', type: 'file', filePath: 'guide.md', label: 'guide.md' },
      },
    });
    expect(dupOpened).toBe(true);
    expect(guideWin.focusCount).toBe(1);

    // Clean off-session OS close removes file:guide.md from persisted storage and clears scrollTop.
    saveFileViewerScrollTop(WS_A, SESSION_A, 'guide.md', 420);
    guideWin.popup.close();
    expect(readFileViewerScrollTop(WS_A, SESSION_A, 'guide.md')).toBeUndefined();
    expect(readStoredLastActiveTabState(SESSION_A)?.viewerTabs?.map((t) => t.id)).toEqual([
      'file:draft.md',
    ]);

    // Dirty off-session OS close + off-session attachment Dock Back both queue in FIFO order without overwriting.
    const { fake: draftWin } = await openDetached({
      tabId: 'file:draft.md',
      payload: {
        kind: 'file',
        tab: { id: 'file:draft.md', type: 'file', filePath: 'draft.md', label: 'draft.md' },
      },
    });
    const { fake: attachWin } = await openDetached({
      tabId: 'attachment:doc-1',
      payload: {
        kind: 'attachment',
        tab: {
          id: 'attachment:doc-1',
          type: 'attachment',
          sessionId: SESSION_A,
          label: 'spec.pdf',
          file: {
            kind: 'file',
            fileId: 'doc-1',
            fileName: 'spec.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 128,
          },
        },
      },
    });
    const dirtyNotices: string[][] = [];
    const unsubNotice = workspaceDetachedPanelsStore.subscribeDirtyCloseNotice((n) =>
      dirtyNotices.push([...n.fileLabels])
    );
    workspaceDetachedPanelsStore.setSaveState(
      { workspaceId: WS_A, rootSessionId: SESSION_A, tabId: 'file:draft.md' },
      'file:draft.md',
      { dirty: true, canSave: true, saving: false, conflict: false, error: false }
    );
    draftWin.popup.close();
    workspaceDetachedPanelsStore.dockBack({
      workspaceId: WS_A,
      rootSessionId: SESSION_A,
      tabId: 'attachment:doc-1',
    });
    unsubNotice();

    expect(attachWin.popup.closed).toBe(true);
    expect(dirtyNotices).toEqual([['draft.md']]);
    const queued = workspaceDetachedPanelsStore.consumePendingRedocks(WS_A, SESSION_A);
    expect(queued.map((r) => r.ensureTabId)).toEqual(['file:draft.md', 'attachment:doc-1']);
    expect(queued[1]?.viewerTabsToUpsert[0]?.type).toBe('attachment');
    expect(workspaceDetachedPanelsStore.consumePendingRedocks(WS_A, SESSION_A)).toEqual([]);
  });

  it('destroys native browser views & device caches on close/revocation/workspace-switch, preserves them on dock-back, and fences scope=none', async () => {
    const destroyCalls: string[] = [];
    const win = window as unknown as Record<string, unknown>;
    win.__LODY_ELECTRON__ = true;
    win.ipc = {
      invoke: vi.fn(async (channel: string, payload?: { browserId?: string }) => {
        if (channel === 'app.prepareDetachedPanelWindow') return `detached-${destroyCalls.length}`;
        if (channel === 'publicBrowser.destroy' && payload?.browserId) {
          destroyCalls.push(payload.browserId);
        }
        return undefined;
      }),
      on: vi.fn(() => () => {}),
      send: vi.fn(),
    };

    const iosScope: DevicePreviewCacheScope = {
      platform: 'ios',
      userId: 'u:1',
      workspaceId: WS_A,
      sessionId: CHILD_SESSION_A,
      instanceId: 'ios-simulator:2',
      machineId: 'm:1' as MachineId,
    };
    const iosKey = buildDevicePreviewCacheKey(iosScope);
    rememberDevicePreviewSnapshot(iosKey, { op: 'op-ios' }, iosScope);

    // 1) Dock Back preserves browser native view and device preview cache.
    const { fake: dockBrowserWin } = await openDetached({
      tabId: 'browser',
      payload: { kind: 'browser' },
    });
    const { fake: dockIosWin } = await openDetached({
      tabId: 'ios-simulator:2',
      subjectSessionId: CHILD_SESSION_A,
      payload: { kind: 'ios-simulator', isPrimary: false },
    });
    workspaceDetachedPanelsStore.dockBack({
      workspaceId: WS_A,
      rootSessionId: SESSION_A,
      tabId: 'browser',
    });
    workspaceDetachedPanelsStore.dockBack({
      workspaceId: WS_A,
      rootSessionId: SESSION_A,
      tabId: 'ios-simulator:2',
    });
    expect(dockBrowserWin.popup.closed).toBe(true);
    expect(dockIosWin.popup.closed).toBe(true);
    expect(destroyCalls).toEqual([]);
    expect(readDevicePreviewSnapshot(iosKey)).toEqual({ op: 'op-ios' });

    // 2) On-session OS close releases subjectSessionId browser & device cache BEFORE notifying bridge.
    const closedTabs: string[] = [];
    const unregBridge = workspaceDetachedPanelsStore.registerActiveBridge({
      workspaceId: WS_A,
      rootSessionId: SESSION_A,
      dockTab: () => {},
      onUserClosedCleanTab: (tabId) => closedTabs.push(tabId),
      onUserClosedDirtyTab: () => {},
    });
    const { fake: childBrowserWin } = await openDetached({
      tabId: 'browser:2',
      subjectSessionId: CHILD_SESSION_A,
      payload: { kind: 'browser' },
    });
    const { fake: childIosWin } = await openDetached({
      tabId: 'ios-simulator:2',
      subjectSessionId: CHILD_SESSION_A,
      payload: { kind: 'ios-simulator', isPrimary: false },
    });
    childBrowserWin.popup.close();
    childIosWin.popup.close();
    unregBridge();
    expect(closedTabs).toEqual(['browser:2', 'ios-simulator:2']);
    expect(destroyCalls).toEqual([`session-browser-${CHILD_SESSION_A}-browser:2`]);
    expect(readDevicePreviewSnapshot(iosKey)).toBeNull();

    // 3) closeForSession purges distinct subjectSessionId drafts and device snapshots.
    rememberDevicePreviewSnapshot(iosKey, { op: 'op-ios-2' }, iosScope);
    saveFileViewerUnsavedDraft({
      workspaceId: WS_A,
      sessionId: CHILD_SESSION_A,
      filePath: 'secret.md',
      baseText: '# Base',
      text: '# Dirty',
    });
    const { fake: revWin } = await openDetached({
      tabId: 'ios-simulator:2',
      subjectSessionId: CHILD_SESSION_A,
      payload: { kind: 'ios-simulator', isPrimary: false },
    });
    workspaceDetachedPanelsStore.closeForSession(WS_A, SESSION_A);
    expect(revWin.popup.closed).toBe(true);
    expect(readDevicePreviewSnapshot(iosKey)).toBeNull();
    expect(peekFileViewerUnsavedDraft(WS_A, CHILD_SESSION_A, 'secret.md', '# Base')).toBeNull();

    // 4) Leaving workspace (scope=none) closes windows, clears caches, and rejects subsequent opens.
    const { fake: exitWin } = await openDetached({
      tabId: 'browser',
      payload: { kind: 'browser' },
    });
    saveFileViewerScrollTop(WS_A, SESSION_A, 'guide.md', 300);
    workspaceDetachedPanelsStore.setWorkspaceScope(null);
    expect(exitWin.popup.closed).toBe(true);
    expect(destroyCalls).toEqual([
      `session-browser-${CHILD_SESSION_A}-browser:2`,
      `session-browser-${SESSION_A}`,
    ]);
    expect(readFileViewerScrollTop(WS_A, SESSION_A, 'guide.md')).toBeUndefined();
    const { opened: blockedAfterExit } = await openDetached({
      tabId: 'files',
      payload: { kind: 'files' },
    });
    expect(blockedAfterExit).toBe(false);
  });

  it('enforces epoch-gated view-state non-resurrection and structured device-preview scope eviction', () => {
    const mountEpoch = getFileViewerViewStateEpoch();
    saveFileViewerScrollTop(WS_A, SESSION_A, 'doc.md', 250);
    saveFileViewerUnsavedDraft({
      workspaceId: WS_A,
      sessionId: SESSION_A,
      filePath: 'doc.md',
      baseText: 'v1',
      text: 'v1-edited',
    });

    // Base text mismatch and cross-workspace reads fail closed.
    expect(peekFileViewerUnsavedDraft(WS_A, SESSION_A, 'doc.md', 'v2')).toBeNull();
    expect(peekFileViewerUnsavedDraft(WS_B, SESSION_A, 'doc.md', 'v1')).toBeNull();

    // Destructive clear bumps epoch so a stale unmount write cannot resurrect discarded state.
    clearFileViewerScrollTop(SESSION_A, 'doc.md');
    clearFileViewerUnsavedDraft(SESSION_A, 'doc.md');
    saveFileViewerScrollTop(WS_A, SESSION_A, 'doc.md', 250, mountEpoch);
    saveFileViewerUnsavedDraft(
      {
        workspaceId: WS_A,
        sessionId: SESSION_A,
        filePath: 'doc.md',
        baseText: 'v1',
        text: 'v1-edited',
      },
      mountEpoch
    );
    expect(readFileViewerScrollTop(WS_A, SESSION_A, 'doc.md')).toBeUndefined();
    expect(peekFileViewerUnsavedDraft(WS_A, SESSION_A, 'doc.md', 'v1')).toBeNull();

    // Workspace switch clears both scrollTop and drafts outside the next workspace.
    saveFileViewerScrollTop(WS_A, SESSION_A, 'doc.md', 180);
    saveFileViewerScrollTop(WS_B, SESSION_A, 'doc.md', 90);
    clearFileViewerViewStateOutsideWorkspace(WS_B);
    expect(readFileViewerScrollTop(WS_A, SESSION_A, 'doc.md')).toBeUndefined();
    expect(readFileViewerScrollTop(WS_B, SESSION_A, 'doc.md')).toBe(90);

    // Structured device-preview scope eviction handles colon-bearing IDs and suffixed instances.
    const ios2Scope: DevicePreviewCacheScope = {
      platform: 'ios',
      userId: 'u:colon',
      workspaceId: WS_A,
      sessionId: SESSION_A,
      instanceId: 'ios-simulator:2',
      machineId: 'm:colon' as MachineId,
    };
    const androidScope: DevicePreviewCacheScope = {
      platform: 'android',
      userId: 'u:colon',
      workspaceId: WS_B,
      sessionId: SESSION_A,
      instanceId: 'android-emulator:1',
      machineId: 'm:colon' as MachineId,
    };
    const ios2Key = buildDevicePreviewCacheKey(ios2Scope);
    const androidKey = buildDevicePreviewCacheKey(androidScope);
    rememberDevicePreviewSnapshot(ios2Key, 'ios-snap', ios2Scope);
    rememberDevicePreviewSnapshot(androidKey, 'android-snap', androidScope);

    clearDevicePreviewForScope({
      platform: 'ios',
      workspaceId: WS_A,
      sessionId: SESSION_A,
      instanceId: 'ios-simulator:2',
    });
    expect(readDevicePreviewSnapshot(ios2Key)).toBeNull();
    expect(readDevicePreviewSnapshot(androidKey)).toBe('android-snap');

    clearDevicePreviewOutsideWorkspace(WS_A);
    expect(readDevicePreviewSnapshot(androidKey)).toBeNull();
  });

  it('routes one-shot browser URL navigation requests only to live matching detached browser records', async () => {
    const { fake: rootBrowserWin } = await openDetached({
      tabId: 'browser',
      subjectSessionId: SESSION_A,
      payload: { kind: 'browser' },
    });
    const { fake: childBrowserWin } = await openDetached({
      tabId: 'browser:2',
      subjectSessionId: CHILD_SESSION_A,
      payload: { kind: 'browser' },
    });
    await openDetached({
      tabId: 'files',
      subjectSessionId: SESSION_A,
      payload: { kind: 'files' },
    });

    const rootFocusSpy = vi.spyOn(rootBrowserWin.popup, 'focus');
    const childFocusSpy = vi.spyOn(childBrowserWin.popup, 'focus');
    const childBrowserScope = { workspaceId: WS_A, rootSessionId: SESSION_A, tabId: 'browser:2' };

    // Routing for CHILD_SESSION_A skips SESSION_A's detached browser without stealing focus,
    // and routes directly to CHILD_SESSION_A's live detached browser:2.
    expect(
      workspaceDetachedPanelsStore.focusAndRequestBrowserUrlNavigation(WS_A, SESSION_A, {
        subjectSessionId: CHILD_SESSION_A,
        url: 'https://example.com/first',
        fromPage: true,
      })
    ).toBe('browser:2');
    expect(rootFocusSpy).not.toHaveBeenCalled();
    expect(childFocusSpy).toHaveBeenCalledTimes(1);

    const firstRecord = workspaceDetachedPanelsStore.getRecord(childBrowserScope);
    expect(
      firstRecord?.payload.kind === 'browser' ? firstRecord.payload.urlNavigationRequest : null
    ).toEqual({
      id: 1,
      url: 'https://example.com/first',
      fromPage: true,
    });

    // Superseding request bumps id; clearing stale id leaves the newer request intact.
    expect(
      workspaceDetachedPanelsStore.focusAndRequestBrowserUrlNavigation(WS_A, SESSION_A, {
        subjectSessionId: CHILD_SESSION_A,
        url: 'https://example.com/second',
        fromPage: true,
      })
    ).toBe('browser:2');
    workspaceDetachedPanelsStore.clearBrowserUrlNavigationRequest(childBrowserScope, 1);
    const afterStaleClear = workspaceDetachedPanelsStore.getRecord(childBrowserScope);
    expect(
      afterStaleClear?.payload.kind === 'browser'
        ? afterStaleClear.payload.urlNavigationRequest
        : null
    ).toEqual({
      id: 2,
      url: 'https://example.com/second',
      fromPage: true,
    });

    // Clearing the matching id consumes the request.
    workspaceDetachedPanelsStore.clearBrowserUrlNavigationRequest(childBrowserScope, 2);
    const afterClear = workspaceDetachedPanelsStore.getRecord(childBrowserScope);
    expect(
      afterClear?.payload.kind === 'browser' ? afterClear.payload.urlNavigationRequest : undefined
    ).toBeNull();

    // A closed popup whose record has not been pruned yet must return null without mutating it.
    Object.defineProperty(childBrowserWin.popup, 'closed', { value: true, configurable: true });
    expect(
      workspaceDetachedPanelsStore.focusAndRequestBrowserUrlNavigation(WS_A, SESSION_A, {
        subjectSessionId: CHILD_SESSION_A,
        url: 'https://example.com/after-close',
        fromPage: true,
      })
    ).toBeNull();
    const deadRecord = workspaceDetachedPanelsStore.getRecord(childBrowserScope);
    expect(
      deadRecord?.payload.kind === 'browser' ? deadRecord.payload.urlNavigationRequest : undefined
    ).toBeNull();
  });
});
