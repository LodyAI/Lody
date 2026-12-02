// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { frame, visualElementStore } from 'framer-motion';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import {
  getSidePanelTabCloseFallback,
  getSidePanelTabSelection,
  getSidePanelTabStateAfterClose,
  SessionSidePanelTabBar,
  type SessionSidePanelOption,
  type SessionSidePanelTabItem,
} from '../src/components/sessions/session-side-panel-tab-bar';
import {
  alignSplitPairInTabOrder,
  createSidePanelInstanceId,
  isMultiInstanceSidePanelKind,
  isSingletonSidePanelKind,
  orderSidePanelTabs,
  parseSidePanelKindFromId,
  reorderSidePanelTabIds,
  resolveSidePanelDropIntent,
} from '../src/components/sessions/side-panel';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TABS: SessionSidePanelTabItem[] = [
  { id: 'files', label: 'Files', kind: 'files', closeable: true },
  { id: 'changes', label: 'All Changes', kind: 'changes', closeable: true },
  { id: 'browser', label: 'Browser', kind: 'browser', closeable: true },
  {
    id: 'file:src/app.tsx',
    label: 'app.tsx',
    kind: 'file',
    filePath: 'src/app.tsx',
    closeable: true,
  },
  {
    id: 'side-session:one',
    label: '(fork) First',
    kind: 'session',
    closeable: true,
  },
  {
    id: 'side-session:two',
    label: '(fork) Second',
    kind: 'session',
    closeable: true,
  },
];
const AVAILABLE_PANELS: SessionSidePanelOption[] = [{ id: 'pr', label: 'PR', kind: 'pr' }];

async function settleLayout() {
  await act(async () => {
    await new Promise<void>((resolve) => frame.postRender(() => resolve()));
    await new Promise<void>((resolve) => frame.postRender(() => resolve()));
  });
}

function getProjection(element: Element) {
  const projection = visualElementStore.get(element)?.projection;
  if (!projection) throw new Error('Expected the real tab Motion projection');
  return projection;
}

describe('getSidePanelTabCloseFallback', () => {
  const tabIds = ['files', 'changes', 'browser'];

  it('prefers the previous tab', () => {
    expect(getSidePanelTabCloseFallback(tabIds, 'browser')).toBe('changes');
    expect(getSidePanelTabCloseFallback(tabIds, 'changes')).toBe('files');
  });

  it('uses the next tab when closing the first tab', () => {
    expect(getSidePanelTabCloseFallback(tabIds, 'files')).toBe('changes');
  });

  it('returns null only when no tab remains', () => {
    expect(getSidePanelTabCloseFallback(['files'], 'files')).toBeNull();
  });
});

describe('getSidePanelTabStateAfterClose', () => {
  it('keeps the sidebar open while another tab remains', () => {
    expect(getSidePanelTabStateAfterClose(['files', 'changes'], 'changes')).toEqual({
      fallbackTabId: 'files',
      sidebarOpen: true,
    });
  });

  it('closes the sidebar with the last tab', () => {
    expect(getSidePanelTabStateAfterClose(['files'], 'files')).toEqual({
      fallbackTabId: null,
      sidebarOpen: false,
    });
  });

  it('ignores a close request for a tab that is no longer open', () => {
    expect(getSidePanelTabStateAfterClose(['files'], 'changes')).toEqual({
      fallbackTabId: null,
      sidebarOpen: true,
    });
  });
});

describe('getSidePanelTabSelection', () => {
  it('keeps fixed panels, side chats, and viewers mutually exclusive', () => {
    expect(getSidePanelTabSelection('side-session:forked')).toEqual({
      activeSidebarTabId: null,
      activeSideSessionId: 'forked',
      activeViewerTabId: null,
    });
    expect(getSidePanelTabSelection('file:README.md')).toEqual({
      activeSidebarTabId: null,
      activeSideSessionId: null,
      activeViewerTabId: 'file:README.md',
    });
    expect(getSidePanelTabSelection('attachment:sess-1:file-1')).toEqual({
      activeSidebarTabId: null,
      activeSideSessionId: null,
      activeViewerTabId: 'attachment:sess-1:file-1',
    });
    expect(getSidePanelTabSelection('files')).toEqual({
      activeSidebarTabId: 'files',
      activeSideSessionId: null,
      activeViewerTabId: null,
    });
  });
});

describe('SessionSidePanelTabBar', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  const onTabSelect = vi.fn();
  const onTabClose = vi.fn();
  const onPanelOpen = vi.fn();

  beforeEach(() => {
    onTabSelect.mockClear();
    onTabClose.mockClear();
    onPanelOpen.mockClear();
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    root = undefined;
    container = undefined;
    vi.restoreAllMocks();
  });

  async function renderTabBar() {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionSidePanelTabBar, {
          tabs: TABS,
          activeTabId: 'files',
          availablePanels: AVAILABLE_PANELS,
          onTabSelect,
          onTabClose,
          onPanelOpen,
          addPanelLabel: 'Add panel',
          closeTabLabel: (label: string) => `Close ${label}`,
        })
      );
    });
  }

  it('closes both functional and dynamic viewer tabs', async () => {
    await renderTabBar();

    const closeFilesButton = container?.querySelector('[aria-label="Close Files"]');
    const closeChangesButton = container?.querySelector('[aria-label="Close All Changes"]');
    const closeBrowserButton = container?.querySelector('[aria-label="Close Browser"]');
    expect(closeFilesButton).toBeInstanceOf(HTMLButtonElement);
    expect(closeChangesButton).toBeInstanceOf(HTMLButtonElement);
    expect(closeBrowserButton).toBeInstanceOf(HTMLButtonElement);

    const closeFileButton = container?.querySelector('[aria-label="Close app.tsx"]');
    expect(closeFileButton).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      (closeFilesButton as HTMLButtonElement).click();
      (closeFileButton as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(onTabClose.mock.calls).toEqual([['files'], ['file:src/app.tsx']]);
    expect(onTabSelect).not.toHaveBeenCalled();
  });

  it('keeps multiple side-session tabs independently selectable and closeable', async () => {
    await renderTabBar();

    const tabs = Array.from(container?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
    await act(async () => tabs.find((tab) => tab.textContent?.includes('(fork) Second'))?.click());
    const closeFirstButton = container?.querySelector('[aria-label="Close (fork) First"]');
    await act(async () => (closeFirstButton as HTMLButtonElement).click());

    expect(onTabSelect).toHaveBeenCalledWith('side-session:two');
    expect(onTabClose).toHaveBeenCalledWith('side-session:one');
  });

  it('releases Review tab layout ownership after close and repeated session unmounts', async () => {
    function ReviewTabs() {
      const [tabs, setTabs] = useState<SessionSidePanelTabItem[]>([
        { id: 'changes', label: 'All Changes', kind: 'changes', closeable: true },
        { id: 'diff:all-changes', label: 'Review diff', kind: 'diff', closeable: true },
      ]);
      return createElement(SessionSidePanelTabBar, {
        tabs,
        activeTabId: tabs.at(-1)?.id ?? null,
        onTabSelect: () => undefined,
        onTabClose: (id: string) => setTabs((current) => current.filter((tab) => tab.id !== id)),
        closeTabLabel: (label: string) => `Close ${label}`,
      });
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    for (let cycle = 0; cycle < 3; cycle++) {
      await act(async () => root?.render(createElement(ReviewTabs)));
      await settleLayout();
      const [changes, diff] = Array.from(container.querySelectorAll('[role="tab"]'), getProjection);
      const projectionRoot = changes.root!;
      const changesId = changes.options.layoutId!;
      const diffId = diff.options.layoutId!;
      expect(projectionRoot.sharedNodes.get(changesId)?.members).toContain(changes);
      expect(projectionRoot.sharedNodes.get(diffId)?.members).toContain(diff);

      await act(async () =>
        container?.querySelector<HTMLButtonElement>('[aria-label="Close Review diff"]')?.click()
      );
      await settleLayout();
      expect(projectionRoot.sharedNodes.has(diffId)).toBe(false);
      expect(projectionRoot.sharedNodes.get(changesId)?.members).toContain(changes);

      await act(async () => root?.render(null));
      await settleLayout();
      expect(projectionRoot.sharedNodes.has(changesId)).toBe(false);
    }
  });

  it('preserves device tab shared-layout handoff and releases the completed owner', async () => {
    const devices: SessionSidePanelTabItem[] = [
      { id: 'ios-simulator', label: 'iOS', kind: 'ios-simulator', closeable: true },
      { id: 'android-emulator', label: 'Android', kind: 'android-emulator', closeable: true },
    ];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDevices = (split: readonly [string, string] | null) =>
      act(() =>
        root?.render(
          createElement(SessionSidePanelTabBar, {
            tabs: devices,
            activeTabId: 'ios-simulator',
            split,
            onTabSelect,
            onTabClose,
            onTabsSplit: () => undefined,
            onTabUnsplit: () => undefined,
            closeTabLabel: (label: string) => `Close ${label}`,
          })
        )
      );
    renderDevices(null);
    await settleLayout();
    const previous = getProjection(container.querySelector('[role="tab"]')!);
    const projectionRoot = previous.root!;
    const layoutId = previous.options.layoutId!;

    renderDevices(['ios-simulator', 'android-emulator']);
    const next = getProjection(container.querySelector('[role="group"] [role="tab"]')!);
    expect(next).not.toBe(previous);
    expect(next.options.layoutId).toBe(layoutId);
    expect(projectionRoot.sharedNodes.get(layoutId)?.lead).toBe(next);
    expect(next.resumeFrom).toBe(previous);
    await settleLayout();
    expect(projectionRoot.sharedNodes.get(layoutId)?.members).toContain(next);

    const layoutIds = Array.from(
      container.querySelectorAll('[role="tab"]'),
      (tab) => getProjection(tab).options.layoutId!
    );
    await act(async () => root?.render(null));
    await settleLayout();
    for (const id of layoutIds) expect(projectionRoot.sharedNodes.has(id)).toBe(false);
  });

  it('draws a split pair as one group in split order that still selects each member', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionSidePanelTabBar, {
          tabs: [
            { id: 'files', label: 'Files', kind: 'files', closeable: true },
            { id: 'ios-simulator', label: 'iOS', kind: 'ios-simulator', closeable: true },
            { id: 'browser', label: 'Browser', kind: 'browser', closeable: true },
            { id: 'android-emulator', label: 'Android', kind: 'android-emulator', closeable: true },
          ],
          activeTabId: 'ios-simulator',
          onTabSelect,
          onTabClose,
          closeTabLabel: (label: string) => `Close ${label}`,
          split: ['android-emulator', 'ios-simulator'],
          onTabsSplit: () => undefined,
          onTabUnsplit: () => undefined,
        })
      );
    });

    const strip = Array.from(
      container.querySelectorAll<HTMLElement>('[role="tablist"] > *'),
      (element) =>
        element.getAttribute('role') === 'group'
          ? `[${Array.from(element.querySelectorAll('[role="tab"]'), (tab) => tab.textContent).join('|')}]`
          : element.textContent
    );
    expect(strip).toEqual(['Files', '[Android|iOS]', 'Browser']);

    const android = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(
      (tab) => tab.textContent === 'Android'
    );
    await act(async () => android?.click());
    expect(onTabSelect).toHaveBeenCalledWith('android-emulator');
    await act(async () =>
      container?.querySelector<HTMLButtonElement>('[aria-label="Close Android"]')?.click()
    );
    expect(onTabClose).toHaveBeenCalledWith('android-emulator');
  });

  it('reorders tabs via horizontal pointer drag and detaches via vertical tear-off drag', async () => {
    const onTabReorder = vi.fn();
    const onTabDetach = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionSidePanelTabBar, {
          tabs: [
            { id: 'files', label: 'Files', kind: 'files', closeable: true },
            { id: 'browser:1', label: 'localhost:3000', kind: 'browser', closeable: true },
            { id: 'browser:2', label: 'localhost:5173', kind: 'browser', closeable: true },
          ],
          activeTabId: 'browser:1',
          onTabSelect,
          onTabClose,
          onTabReorder,
          onTabDetach,
          closeTabLabel: (label: string) => `Close ${label}`,
        })
      );
    });

    const tabElements = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    const bar = container.firstElementChild as HTMLElement;
    bar.getBoundingClientRect = () =>
      ({ left: 0, right: 360, top: 0, bottom: 40, width: 360, height: 40 }) as DOMRect;
    tabElements[0]!.getBoundingClientRect = () =>
      ({ left: 0, right: 100, top: 6, bottom: 34, width: 100, height: 28 }) as DOMRect;
    tabElements[1]!.getBoundingClientRect = () =>
      ({ left: 106, right: 220, top: 6, bottom: 34, width: 114, height: 28 }) as DOMRect;
    tabElements[2]!.getBoundingClientRect = () =>
      ({ left: 226, right: 340, top: 6, bottom: 34, width: 114, height: 28 }) as DOMRect;

    // Drag first tab past the third tab horizontally to reorder.
    await act(async () => {
      tabElements[0]!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 40, clientY: 20 })
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 320, clientY: 20 })
      );
    });
    expect(document.querySelector('[data-side-panel-drop-indicator]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 320, clientY: 20 })
      );
    });
    expect(onTabReorder).toHaveBeenCalledWith('files', 3);

    // Pull second browser tab vertically clear of the tab strip to tear off into a window.
    await act(async () => {
      tabElements[2]!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 2, clientX: 280, clientY: 20 })
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, pointerId: 2, clientX: 280, clientY: 140 })
      );
    });
    expect(document.querySelector('[data-side-panel-drag-ghost]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 2,
          clientX: 280,
          clientY: 140,
          screenX: 600,
          screenY: 320,
        })
      );
    });
    expect(onTabDetach).toHaveBeenCalledWith('browser:2', { screenX: 600, screenY: 320 });
  });
});

describe('side-panel registry, ordering, and unified drop intent', () => {
  it('classifies singleton vs multi-instance kinds and parses legacy + multi-instance ids', () => {
    expect(isSingletonSidePanelKind('files')).toBe(true);
    expect(isSingletonSidePanelKind('changes')).toBe(true);
    expect(isSingletonSidePanelKind('pr')).toBe(true);
    expect(isMultiInstanceSidePanelKind('browser')).toBe(true);
    expect(isMultiInstanceSidePanelKind('ios-simulator')).toBe(true);
    expect(isMultiInstanceSidePanelKind('android-emulator')).toBe(true);

    expect(createSidePanelInstanceId('files')).toBe('files');
    const firstBrowser = createSidePanelInstanceId('browser');
    const secondBrowser = createSidePanelInstanceId('browser', new Set([firstBrowser]));
    expect(firstBrowser).not.toBe(secondBrowser);
    expect(parseSidePanelKindFromId('browser')).toBe('browser');
    expect(parseSidePanelKindFromId(firstBrowser)).toBe('browser');
    expect(parseSidePanelKindFromId('ios-simulator:v17')).toBe('ios-simulator');
    expect(parseSidePanelKindFromId('file:src/main.ts')).toBe('file');
  });

  it('orders mixed tab kinds freely and keeps split pairs adjacent on reorder', () => {
    const ordered = orderSidePanelTabs(
      [
        { id: 'files' },
        { id: 'browser:1' },
        { id: 'file:a.ts' },
        { id: 'side-session:s1' },
      ],
      ['file:a.ts', 'browser:1', 'files']
    );
    expect(ordered.map((item) => item.id)).toEqual([
      'file:a.ts',
      'browser:1',
      'files',
      'side-session:s1',
    ]);

    const aligned = alignSplitPairInTabOrder(
      ['files', 'ios-simulator:1', 'browser:1', 'ios-simulator:2'],
      ['ios-simulator:2', 'ios-simulator:1']
    );
    expect(aligned).toEqual(['files', 'ios-simulator:2', 'ios-simulator:1', 'browser:1']);

    const movedPastSplit = reorderSidePanelTabIds({
      tabIds: aligned,
      draggedTabId: 'browser:1',
      targetSlotIndex: 1,
      split: ['ios-simulator:2', 'ios-simulator:1'],
    });
    expect(movedPastSplit).toEqual(['files', 'browser:1', 'ios-simulator:2', 'ios-simulator:1']);
  });

  it('resolves split for two iOS simulators, reorder between tabs, and tear-off detach', () => {
    const slots = [
      { id: 'files', kind: 'files' as const, left: 0, right: 100 },
      { id: 'ios-simulator:1', kind: 'ios-simulator' as const, left: 106, right: 206 },
      { id: 'ios-simulator:2', kind: 'ios-simulator' as const, left: 212, right: 312 },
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

    // Dragging one iOS simulator onto the left inner zone of another pairs them in a split.
    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'ios-simulator:1',
        draggedKind: 'ios-simulator',
        pointerX: 255,
        pointerY: 20,
      })
    ).toEqual({ kind: 'split', split: ['ios-simulator:1', 'ios-simulator:2'] });

    // Dragging a non-splittable tab horizontally reorders it.
    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'files',
        draggedKind: 'files',
        pointerX: 280,
        pointerY: 20,
      })
    ).toEqual({ kind: 'reorder', tabId: 'files', targetSlotIndex: 3 });

    // Pulling clear of the tab strip or outside the window triggers detach.
    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'files',
        draggedKind: 'files',
        pointerX: 50,
        pointerY: 120,
      })
    ).toEqual({ kind: 'detach', tabId: 'files' });
    expect(
      resolveSidePanelDropIntent({
        ...base,
        draggedTabId: 'files',
        draggedKind: 'files',
        pointerX: -10,
        pointerY: 20,
      })
    ).toEqual({ kind: 'detach', tabId: 'files' });
  });
});
