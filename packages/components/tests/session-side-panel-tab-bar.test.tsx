// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { frame, visualElementStore } from 'framer-motion';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import {
  SessionSidePanelTabBar,
  type SessionSidePanelTabItem,
} from '../src/components/sessions/session-side-panel-tab-bar';
import type { SidePanelTabSplit } from '../src/components/sessions/side-panel';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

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

describe('SessionSidePanelTabBar motion projection boundary', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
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

  it('releases Review tab layout ownership after close and repeated session unmounts', async () => {
    function ReviewTabs() {
      const [tabs, setTabs] = useState<SessionSidePanelTabItem[]>([
        { id: 'changes', label: 'All Changes', kind: 'changes', closeable: true },
        { id: 'diff:all-changes', label: 'Review diff', kind: 'diff', closeable: true },
      ]);
      return createElement(SessionSidePanelTabBar, {
        scopeKey: 'session-review',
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
    const renderDevices = (split: SidePanelTabSplit | null) =>
      act(() =>
        root?.render(
          createElement(SessionSidePanelTabBar, {
            scopeKey: 'session-devices',
            tabs: devices,
            activeTabId: 'ios-simulator',
            split,
            onTabSelect: () => undefined,
            onTabClose: () => undefined,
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

  it('uses horizontal max-content overflow container so English and Chinese tabs keep readable width', async () => {
    const tabs: SessionSidePanelTabItem[] = [
      { id: 'changes', label: 'All Changes', kind: 'changes', closeable: true },
      { id: 'files', label: 'Files', kind: 'files', closeable: true },
      {
        id: 'file:auth.ts',
        label: 'auth.ts',
        kind: 'file',
        filePath: 'src/auth.ts',
        closeable: true,
      },
      { id: 'diff:all-changes', label: '全部更改', kind: 'diff', closeable: true },
    ];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        createElement(SessionSidePanelTabBar, {
          scopeKey: 'session-narrow',
          tabs,
          activeTabId: 'diff:all-changes',
          onTabSelect: () => undefined,
          onTabClose: () => undefined,
          closeTabLabel: (label: string) => `Close ${label}`,
        })
      )
    );

    const tablist = container.querySelector('[role="tablist"]');
    const scrollContent = tablist?.parentElement;
    expect(scrollContent?.style.width).toBe('max-content');
    expect(scrollContent?.style.minWidth).toBe('100%');
    expect(Array.from(container.querySelectorAll('[role="tab"]'), (el) => el.textContent)).toEqual([
      'All Changes',
      'Files',
      'auth.ts',
      '全部更改',
    ]);
  });

  it('keeps pinned tabs beside the scrolling ones and names them when only their icon fits', async () => {
    const pinned: SessionSidePanelTabItem[] = [
      { id: 'board', label: 'Tasks', kind: 'board', pinned: true },
      { id: 'connectors', label: 'Connectors', kind: 'connectors', pinned: true },
    ];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onTabSelect = vi.fn();
    const renderBar = (tabs: SessionSidePanelTabItem[]) =>
      act(() =>
        root?.render(
          createElement(SessionSidePanelTabBar, {
            scopeKey: 'bot',
            tabs,
            activeTabId: 'board',
            onTabSelect,
            onTabClose: () => undefined,
            closeTabLabel: (label: string) => `Close ${label}`,
          })
        )
      );
    const labels = () =>
      Array.from(container!.querySelectorAll('[role="tab"]'), (tab) => tab.textContent);

    await renderBar(pinned);
    expect(labels()).toEqual(['Tasks', 'Connectors']);

    await renderBar([
      ...pinned,
      { id: 'session:child', label: 'Child audit', kind: 'session', closeable: true },
    ]);
    expect(labels()).toEqual(['', '', 'Child audit']);
    const connectors = container.querySelector<HTMLElement>(
      '[role="tab"][aria-label="Connectors"]'
    );
    const child = container.querySelectorAll('[role="tab"]')[2]!;
    expect(connectors?.closest('[role="tablist"]')).not.toBe(child.closest('[role="tablist"]'));
    await act(async () => connectors?.click());
    expect(onTabSelect).toHaveBeenCalledWith('connectors');
  });

  it('detaches Framer Motion layout projections when scopeKey changes across sessions', async () => {
    const tabsA: SessionSidePanelTabItem[] = [
      { id: 'changes', label: 'All Changes', kind: 'changes', closeable: true },
      { id: 'files', label: 'Files', kind: 'files', closeable: true },
    ];
    const tabsB: SessionSidePanelTabItem[] = [
      { id: 'files', label: 'Files', kind: 'files', closeable: true },
      { id: 'changes', label: 'All Changes', kind: 'changes', closeable: true },
    ];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderBar = (scopeKey: string, tabs: SessionSidePanelTabItem[], activeTabId: string) =>
      act(() =>
        root?.render(
          createElement(SessionSidePanelTabBar, {
            scopeKey,
            tabs,
            activeTabId,
            onTabSelect: () => undefined,
            onTabClose: () => undefined,
            closeTabLabel: (label: string) => `Close ${label}`,
          })
        )
      );

    await renderBar('session-a', tabsA, 'changes');
    await settleLayout();
    const beforeFilesEl = container.querySelectorAll('[role="tab"]')[1]!;
    const beforeProjection = getProjection(beforeFilesEl);
    const projectionRoot = beforeProjection.root!;
    const beforeLayoutId = beforeProjection.options.layoutId!;

    await renderBar('session-b', tabsB, 'files');
    const afterFilesEl = container.querySelectorAll('[role="tab"]')[0]!;
    const afterProjection = getProjection(afterFilesEl);

    expect(afterFilesEl).not.toBe(beforeFilesEl);
    expect(afterProjection.options.layoutId).not.toBe(beforeLayoutId);
    expect(afterProjection.resumeFrom).toBeUndefined();
    await settleLayout();
    expect(projectionRoot.sharedNodes.has(beforeLayoutId)).toBe(false);
  });

  it('does not replay the split-group entrance animation when switching between two split sessions', async () => {
    const devices: SessionSidePanelTabItem[] = [
      { id: 'ios-simulator', label: 'iOS', kind: 'ios-simulator', closeable: true },
      { id: 'android-emulator', label: 'Android', kind: 'android-emulator', closeable: true },
    ];
    const split: SidePanelTabSplit = ['ios-simulator', 'android-emulator'];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderSplit = (scopeKey: string) =>
      act(() =>
        root?.render(
          createElement(SessionSidePanelTabBar, {
            scopeKey,
            tabs: devices,
            activeTabId: 'ios-simulator',
            split,
            onTabSelect: () => undefined,
            onTabClose: () => undefined,
            onTabsSplit: () => undefined,
            onTabUnsplit: () => undefined,
            closeTabLabel: (label: string) => `Close ${label}`,
          })
        )
      );

    await renderSplit('session-a');
    await settleLayout();
    const beforeGroup = container.querySelector<HTMLElement>('[role="group"]')!;
    expect(beforeGroup).not.toBeNull();

    // Switch to another session that also restores a split group.
    await renderSplit('session-b');
    const afterGroup = container.querySelector<HTMLElement>('[role="group"]')!;
    expect(afterGroup).not.toBe(beforeGroup);
    expect(afterGroup.style.opacity).not.toBe('0.6');
    expect(afterGroup.style.transform).not.toContain('scale(0.96)');
  });

  it('keeps exact tab count across split/unsplit and preserves drag-to-reorder after unsplit', async () => {
    class TestPointerEvent extends MouseEvent {
      readonly pointerId: number;
      readonly isPrimary: boolean;
      readonly pointerType: string;

      constructor(
        type: string,
        init: MouseEventInit & {
          pointerId?: number;
          isPrimary?: boolean;
          pointerType?: string;
        } = {}
      ) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
        this.isPrimary = init.isPrimary ?? true;
        this.pointerType = init.pointerType ?? 'mouse';
      }
    }

    const originalPointerEvent = globalThis.PointerEvent;
    Object.defineProperty(globalThis, 'PointerEvent', {
      configurable: true,
      value: TestPointerEvent,
    });

    try {
      const tabs: SessionSidePanelTabItem[] = [
        { id: 'ios-simulator', label: 'iOS', kind: 'ios-simulator', closeable: true },
        { id: 'android-emulator', label: 'Android', kind: 'android-emulator', closeable: true },
        { id: 'files', label: 'Files', kind: 'files', closeable: true },
      ];
      const onTabReorder = vi.fn();
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      const renderBar = (split: SidePanelTabSplit | null) =>
        act(() =>
          root?.render(
            createElement(SessionSidePanelTabBar, {
              scopeKey: 'session-split-drag',
              tabs,
              activeTabId: 'ios-simulator',
              split,
              onTabSelect: () => undefined,
              onTabClose: () => undefined,
              onTabReorder,
              onTabsSplit: () => undefined,
              onTabUnsplit: () => undefined,
              closeTabLabel: (label: string) => `Close ${label}`,
            })
          )
        );

      await renderBar(null);
      expect(container.querySelectorAll('[role="tab"]')).toHaveLength(3);

      // Split two device tabs: tab count stays exact (no duplicate exiting nodes).
      await renderBar(['ios-simulator', 'android-emulator']);
      expect(container.querySelectorAll('[role="tab"]')).toHaveLength(3);

      // Undo the split: tab count stays exact and all tab refs remain registered.
      await renderBar(null);
      const renderedTabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
      expect(renderedTabs).toHaveLength(3);

      // Provide deterministic geometry for the bar and each tab, then drag Files to slot 0.
      const bar = container.firstElementChild as HTMLElement;
      vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        right: 400,
        bottom: 40,
        width: 400,
        height: 40,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      renderedTabs.forEach((tabEl, index) => {
        const left = index * 100;
        vi.spyOn(tabEl, 'getBoundingClientRect').mockReturnValue({
          left,
          top: 6,
          right: left + 96,
          bottom: 34,
          width: 96,
          height: 28,
          x: left,
          y: 6,
          toJSON: () => ({}),
        });
      });

      const filesTab = renderedTabs[2]!;
      await act(async () => {
        filesTab.dispatchEvent(
          new TestPointerEvent('pointerdown', {
            bubbles: true,
            button: 0,
            clientX: 240,
            clientY: 20,
          })
        );
      });
      await act(async () => {
        document.dispatchEvent(
          new TestPointerEvent('pointermove', {
            bubbles: true,
            button: 0,
            clientX: 220,
            clientY: 20,
          })
        );
      });
      await act(async () => {
        document.dispatchEvent(
          new TestPointerEvent('pointermove', {
            bubbles: true,
            button: 0,
            clientX: 10,
            clientY: 20,
          })
        );
      });
      expect(document.querySelector('[data-side-panel-drop-indicator]')).not.toBeNull();
      await act(async () => {
        document.dispatchEvent(
          new TestPointerEvent('pointerup', {
            bubbles: true,
            button: 0,
            clientX: 10,
            clientY: 20,
          })
        );
      });

      expect(onTabReorder).toHaveBeenCalledWith('files', 0);
    } finally {
      Object.defineProperty(globalThis, 'PointerEvent', {
        configurable: true,
        value: originalPointerEvent,
      });
    }
  });
});
