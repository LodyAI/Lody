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
});
