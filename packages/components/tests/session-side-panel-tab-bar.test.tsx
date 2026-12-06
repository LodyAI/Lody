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
import { PopupWindowShell } from '../src/lib/popup-window-portal';
import { WINDOW_DRAG_EXEMPT_CLASS } from '../src/ui/window-drag-region';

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

  it('handles clicks, close, drag reorder, and drag detach through dnd-kit without stuck state', async () => {
    const selected: string[] = [];
    const closed: string[] = [];
    const reordered: Array<[string, number]> = [];
    const detached: string[] = [];
    const tabs: SessionSidePanelTabItem[] = [
      { id: 'files', label: 'Files', kind: 'files', closeable: true },
      { id: 'changes', label: 'Changes', kind: 'changes', closeable: true },
    ];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () =>
      root?.render(
        createElement(SessionSidePanelTabBar, {
          tabs,
          activeTabId: 'files',
          availablePanels: [{ id: 'browser', kind: 'browser', label: 'Browser' }],
          onTabSelect: (id) => selected.push(id),
          onTabClose: (id) => closed.push(id),
          onTabReorder: (id, slot) => reordered.push([id, slot]),
          onTabDetach: (id) => detached.push(id),
          closeTabLabel: (label) => `Close ${label}`,
        })
      )
    );

    const [filesTab, changesTab] = Array.from(
      container.querySelectorAll<HTMLDivElement>('[role="tab"]')
    );
    expect(filesTab?.className).toContain(WINDOW_DRAG_EXEMPT_CLASS);
    expect(changesTab?.className).toContain(WINDOW_DRAG_EXEMPT_CLASS);

    const addButton = container.querySelector<HTMLButtonElement>('button[aria-label="Add panel"]');
    expect(addButton).not.toBeNull();
    expect(addButton?.querySelector('button')).toBeNull();

    const rectOf = (left: number, right: number, top = 0, bottom = 40): DOMRect =>
      ({
        left,
        right,
        top,
        bottom,
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
        toJSON: () => ({}),
      }) as DOMRect;
    vi.spyOn(container.firstElementChild!, 'getBoundingClientRect').mockReturnValue(
      rectOf(0, 400, 0, 40)
    );
    vi.spyOn(filesTab!, 'getBoundingClientRect').mockReturnValue(rectOf(10, 110, 6, 34));
    vi.spyOn(changesTab!, 'getBoundingClientRect').mockReturnValue(rectOf(120, 220, 6, 34));

    const makePointerEvent = (
      type: string,
      init: { clientX: number; clientY: number; button?: number; buttons?: number }
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: init.clientX,
        clientY: init.clientY,
        button: init.button ?? 0,
        buttons: init.buttons ?? 0,
      });
      Object.defineProperties(event, {
        pointerId: { value: 1 },
        pointerType: { value: 'mouse' },
        isPrimary: { value: true },
      });
      return event;
    };

    await act(async () => {
      changesTab!.dispatchEvent(
        makePointerEvent('pointerdown', { clientX: 150, clientY: 20, buttons: 1 })
      );
      document.dispatchEvent(
        makePointerEvent('pointerup', { clientX: 150, clientY: 20, buttons: 0 })
      );
      changesTab!.click();
    });
    expect(selected).toEqual(['changes']);

    await act(async () => {
      document.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 260, clientY: 90, buttons: 0 })
      );
    });
    expect(document.querySelector('[data-side-panel-drag-ghost]')).toBeNull();

    const closeChanges = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close Changes"]'
    );
    await act(async () => {
      closeChanges!.dispatchEvent(
        makePointerEvent('pointerdown', { clientX: 210, clientY: 20, buttons: 1 })
      );
      closeChanges!.click();
    });
    expect(closed).toEqual(['changes']);

    await act(async () => {
      filesTab!.dispatchEvent(
        makePointerEvent('pointerdown', { clientX: 40, clientY: 20, buttons: 1 })
      );
      document.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 52, clientY: 20, buttons: 1 })
      );
      document.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 210, clientY: 20, buttons: 1 })
      );
    });
    expect(document.querySelector('[data-side-panel-drag-ghost]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(
        makePointerEvent('pointerup', { clientX: 210, clientY: 20, buttons: 0 })
      );
    });
    expect(reordered).toEqual([['files', 2]]);
    expect(document.querySelector('[data-side-panel-drag-ghost]')).toBeNull();

    await act(async () => {
      changesTab!.dispatchEvent(
        makePointerEvent('pointerdown', { clientX: 150, clientY: 20, buttons: 1 })
      );
      document.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 150, clientY: 32, buttons: 1 })
      );
      document.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 150, clientY: 120, buttons: 1 })
      );
    });
    await act(async () => {
      document.dispatchEvent(
        makePointerEvent('pointerup', { clientX: 150, clientY: 120, buttons: 0 })
      );
    });
    expect(detached).toEqual(['changes']);
    expect(document.querySelector('[data-side-panel-drag-ghost]')).toBeNull();
  });

  it('mirrors body-linked production stylesheets and head styles into detached popup documents', async () => {
    const bodyLink = document.createElement('link');
    bodyLink.rel = 'stylesheet';
    bodyLink.href = 'file:///app/assets/index.css';
    document.body.appendChild(bodyLink);

    const headStyle = document.createElement('style');
    headStyle.textContent = '.drag-header { -webkit-app-region: drag; }';
    document.head.appendChild(headStyle);

    const popupDocument = document.implementation.createHTMLDocument('detached');
    const fakePopup = { document: popupDocument, closed: false } as unknown as Window;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      await act(async () =>
        root?.render(
          createElement(
            PopupWindowShell,
            { popup: fakePopup, title: 'PR #3789' },
            createElement('div', null, 'body')
          )
        )
      );

      expect(popupDocument.title).toBe('PR #3789');
      const mirroredLinks = Array.from(
        popupDocument.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')
      );
      expect(mirroredLinks.some((link) => link.getAttribute('href') === bodyLink.href)).toBe(true);
      const mirroredStyles = Array.from(popupDocument.head.querySelectorAll('style')).map(
        (style) => style.textContent
      );
      expect(mirroredStyles).toContain('.drag-header { -webkit-app-region: drag; }');
    } finally {
      bodyLink.remove();
      headStyle.remove();
    }
  });
});
