// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initI18n } from '../src/i18n';
import { ZoomableImageViewer } from '../src/components/shared/zoomable-image-viewer';
import { PendingImageMarkupDialog } from '../src/components/sessions/pending-image-markup-dialog';
import { MermaidDiagramViewer } from '../src/components/ai-gui/mermaid-diagram-viewer';
import { WINDOW_DRAG_EXEMPT_CLASS, WINDOW_DRAG_REGION_CLASS } from '../src/ui/window-drag-region';

vi.mock('../src/lib/electron', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/electron')>()),
  isElectronRenderer: () => true,
  isMacOSElectronRenderer: () => true,
  isWindowsElectronRenderer: () => false,
  useElectronFullscreen: () => false,
}));

function hasDragExemption(element: Element | null): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.classList.contains(WINDOW_DRAG_EXEMPT_CLASS)) return true;
    if (node.classList.contains(WINDOW_DRAG_REGION_CLASS)) return false;
  }
  return false;
}

describe('full-screen viewer overlays exclude Electron window drag regions', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = undefined;
    container?.remove();
    container = undefined;
  });

  it('exempts ZoomableImageViewer modal and top toolbar controls (including Mark up image) from native window dragging', async () => {
    const onAnnotate = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root?.render(
        <ZoomableImageViewer
          open
          onClose={onClose}
          onAnnotate={onAnnotate}
          images={[{ key: 'shot', src: 'blob:lody/shot', fileName: 'shot.png' }]}
          index={0}
        />
      );
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    const banner = dialog?.querySelector('.PhotoView-Slider__BannerWrap');
    const markupButton = [...(dialog?.querySelectorAll('button') ?? [])].find((button) =>
      button.textContent?.includes('Mark up image')
    );
    const closeButton = dialog?.querySelector('button[aria-label="Close image preview"]');

    expect(dialog).toBeTruthy();
    expect(banner).toBeTruthy();
    expect(markupButton).toBeTruthy();
    expect(closeButton).toBeTruthy();

    expect(dialog!.classList.contains(WINDOW_DRAG_EXEMPT_CLASS)).toBe(true);
    expect(banner!.classList.contains(WINDOW_DRAG_EXEMPT_CLASS)).toBe(true);
    expect(hasDragExemption(markupButton!)).toBe(true);
    expect(hasDragExemption(closeButton!)).toBe(true);

    await act(async () => {
      markupButton!.click();
    });
    expect(onAnnotate).toHaveBeenCalledTimes(1);
  });

  it('exempts PendingImageMarkupDialog lightbox from native window dragging', async () => {
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    await act(async () => {
      root?.render(<PendingImageMarkupDialog file={file} onClose={vi.fn()} onAdd={() => true} />);
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog!.classList.contains(WINDOW_DRAG_EXEMPT_CLASS)).toBe(true);
  });

  it('exempts MermaidDiagramViewer dialog and top controls from native window dragging', async () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '400');
    svg.setAttribute('height', '300');
    await act(async () => {
      root?.render(
        <MermaidDiagramViewer
          selection={{
            svg,
            naturalWidth: 400,
            naturalHeight: 300,
          }}
          onClose={vi.fn()}
        />
      );
    });

    const dialog = document.body.querySelector('[data-testid="mermaid-diagram-viewer"]');
    const closeButton = document.body.querySelector('[data-testid="mermaid-diagram-viewer-close"]');
    const controls = closeButton?.parentElement ?? null;

    expect(dialog).toBeTruthy();
    expect(controls).toBeTruthy();
    expect(dialog!.classList.contains(WINDOW_DRAG_EXEMPT_CLASS)).toBe(true);
    expect(controls!.classList.contains(WINDOW_DRAG_EXEMPT_CLASS)).toBe(true);
    expect(hasDragExemption(closeButton)).toBe(true);
  });
});
