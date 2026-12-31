// @vitest-environment jsdom
import React, {
  act,
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  type HTMLAttributes,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const sidebarPanelMock = vi.hoisted(() => ({
  collapse: vi.fn(),
  getSize: vi.fn(() => 25),
  isCollapsed: vi.fn(() => false),
  resize: vi.fn(),
  lastOnAnimationComplete: null as (() => void) | null,
}));

vi.mock('../src/ui/resizable', () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: forwardRef<
    unknown,
    {
      children: React.ReactNode;
      id?: string;
      style?: React.CSSProperties;
      onCollapse?: () => void;
    }
  >(function MockResizablePanel({ children, id, style, onCollapse }, ref) {
    // The library restores the remembered width on mount and reports a zero one.
    useLayoutEffect(() => {
      if (id === 'sidebar' && sidebarPanelMock.getSize() === 0) onCollapse?.();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useImperativeHandle(ref, () =>
      id === 'sidebar'
        ? {
            collapse: sidebarPanelMock.collapse,
            getSize: sidebarPanelMock.getSize,
            isCollapsed: sidebarPanelMock.isCollapsed,
            resize: sidebarPanelMock.resize,
          }
        : {}
    );
    return (
      <div data-panel-id={id} style={style}>
        {children}
      </div>
    );
  }),
  ResizableHandle: ({ disabled }: { disabled?: boolean }) => (
    <div data-disabled={String(Boolean(disabled))} />
  ),
}));

vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  motion: {
    div: ({
      animate: _animate,
      exit: _exit,
      initial: _initial,
      onAnimationComplete,
      transition: _transition,
      ...props
    }: HTMLAttributes<HTMLDivElement> & {
      animate?: unknown;
      exit?: unknown;
      initial?: unknown;
      onAnimationComplete?: () => void;
      transition?: unknown;
    }) => {
      if (onAnimationComplete) {
        sidebarPanelMock.lastOnAnimationComplete = onAnimationComplete;
      }
      return <div {...props} />;
    },
  },
  useReducedMotion: () => false,
}));

import {
  DesktopSessionDetailLayout,
  type DesktopSessionDetailLayoutProps,
} from '../src/components/sessions/desktop-session-detail-layout';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('DesktopSessionDetailLayout', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  const renderLayout = (overrides: Partial<DesktopSessionDetailLayoutProps>) => {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root?.render(
        <DesktopSessionDetailLayout
          defaultSizes={{ main: 70, sidebar: 30 }}
          topBar={null}
          chatSurfaces={null}
          terminalDock={null}
          secondaryPanel={null}
          sidebarOpen
          onSidebarCollapse={() => {}}
          deleteConfirmDialog={null}
          {...overrides}
        />
      );
    });
    if (!container) throw new Error('Expected a mounted container');
    return container;
  };

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    container?.remove();
    root = undefined;
    container = undefined;
    sidebarPanelMock.collapse.mockReset();
    sidebarPanelMock.getSize.mockReset().mockReturnValue(25);
    sidebarPanelMock.isCollapsed.mockReset().mockReturnValue(false);
    sidebarPanelMock.resize.mockReset();
    sidebarPanelMock.lastOnAnimationComplete = null;
  });

  it('keeps the terminal dock inside the chat panel and outside the sidebar panel', () => {
    const mounted = renderLayout({
      topBar: <div data-testid="top-bar" />,
      chatSurfaces: <div data-testid="chat-surfaces" />,
      terminalDock: <div data-testid="terminal-dock" />,
      secondaryPanel: <div data-testid="secondary-panel" />,
    });

    const terminalDock = mounted.querySelector('[data-testid="terminal-dock"]');
    const chatPanel = mounted.querySelector('[data-panel-id="chat"]');
    const sidebarPanel = mounted.querySelector('[data-panel-id="sidebar"]');

    expect(terminalDock).not.toBeNull();
    expect(chatPanel?.contains(terminalDock)).toBe(true);
    expect(sidebarPanel?.contains(terminalDock)).toBe(false);
  });

  it('keeps the secondary panel mounted while the sidebar is collapsed', () => {
    const secondaryPanel = <div data-testid="secondary-panel" />;
    const mounted = renderLayout({ secondaryPanel, sidebarOpen: true });
    const openPanel = mounted.querySelector('[data-testid="secondary-panel"]');
    expect(openPanel).not.toBeNull();

    renderLayout({ secondaryPanel, sidebarOpen: false });
    const collapsedPanel = mounted.querySelector('[data-testid="secondary-panel"]');

    // A remount would have produced a different DOM node.
    expect(collapsedPanel).toBe(openPanel);
    const motionWrapper = collapsedPanel?.closest<HTMLElement>('[aria-hidden="true"]');
    expect(motionWrapper).not.toBeNull();
    expect(collapsedPanel?.closest('[inert]')).not.toBeNull();

    // During an animated close, the sliding content stays visible until
    // `onAnimationComplete` fires instead of disappearing on frame 0.
    const classBeforeComplete = motionWrapper?.className;
    expect(sidebarPanelMock.lastOnAnimationComplete).toBeTypeOf('function');
    act(() => {
      sidebarPanelMock.lastOnAnimationComplete?.();
    });
    expect(motionWrapper?.className).not.toBe(classBeforeComplete);
  });

  it('hides the sidebar immediately when collapsed by a session restore', () => {
    const secondaryPanel = <div data-testid="secondary-panel" />;
    const mounted = renderLayout({ secondaryPanel, sidebarOpen: true, sidebarRestoreSeq: 0 });
    const openWrapper = mounted
      .querySelector('[data-testid="secondary-panel"]')
      ?.closest<HTMLElement>('[aria-hidden]');

    renderLayout({ secondaryPanel, sidebarOpen: false, sidebarRestoreSeq: 1 });
    const restoredClass = openWrapper?.className;
    expect(openWrapper?.getAttribute('aria-hidden')).toBe('true');

    // Completing the 0ms transition is a no-op because it was already hidden.
    act(() => {
      sidebarPanelMock.lastOnAnimationComplete?.();
    });
    expect(openWrapper?.className).toBe(restoredClass);
  });

  it('overlays the Bot task panel once and restores the same chat when the card widens', () => {
    const content = {
      chatSurfaces: <textarea defaultValue="Draft" />,
      secondaryPanel: <button>Tasks</button>,
      sidebarOpen: true,
    };
    const mounted = renderLayout(content);
    const draft = mounted.querySelector('textarea')!;
    draft.value = 'Unsent';
    const split = mounted.querySelector('[data-panel-id="sidebar"]')!;
    expect(split.contains(mounted.querySelector('button'))).toBe(true);

    renderLayout({ ...content, overlaySidebar: true });
    expect(draft.closest('[inert]')).not.toBeNull();
    expect(mounted.querySelectorAll('button')).toHaveLength(1);
    expect(split.contains(mounted.querySelector('button'))).toBe(false);
    expect(mounted.querySelector('button')?.closest('[inert]')).toBeNull();

    renderLayout(content);
    expect(mounted.querySelector('textarea')).toBe(draft);
    expect(draft.value).toBe('Unsent');
    expect(draft.closest('[inert]')).toBeNull();
    expect(mounted.querySelectorAll('button')).toHaveLength(1);
    expect(split.contains(mounted.querySelector('button'))).toBe(true);
  });

  it('opens at its default width when the last page left the panel collapsed', () => {
    sidebarPanelMock.isCollapsed.mockReturnValue(true);
    let size = 0;
    sidebarPanelMock.getSize.mockImplementation(() => size);
    sidebarPanelMock.resize.mockImplementation((next: number) => {
      size = next;
    });
    const onSidebarCollapse = vi.fn();

    renderLayout({ sidebarOpen: true, onSidebarCollapse });

    expect(onSidebarCollapse).not.toHaveBeenCalled();
    expect(size).toBe(30);
  });
});
