// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

import { useIsCompactDesktop, useIsMobile } from '../src/hooks/use-mobile';

function setViewportSize(width: number, height = 800) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    value: height,
  });
}

function setNavigatorIdentity(userAgent: string, mobileHint?: boolean) {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: userAgent,
  });
  Object.defineProperty(window.navigator, 'userAgentData', {
    configurable: true,
    value: mobileHint === undefined ? undefined : { mobile: mobileHint },
  });
}

function setElectronShell(enabled: boolean) {
  Object.defineProperty(window, '__LODY_ELECTRON__', {
    configurable: true,
    value: enabled ? true : undefined,
  });
}

function LayoutProbe() {
  const isMobile = useIsMobile();
  const compact = useIsCompactDesktop();
  return (
    <div data-testid="layout">
      {isMobile ? 'mobile' : 'desktop'}:{compact ? 'compact' : 'full'}
    </div>
  );
}

describe('mobile layout selection', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    Reflect.deleteProperty(window.navigator, 'userAgent');
    Reflect.deleteProperty(window.navigator, 'userAgentData');
    Reflect.deleteProperty(window, '__LODY_ELECTRON__');
    Reflect.deleteProperty(window, '__LODY_NATIVE__');
    Reflect.deleteProperty(document.documentElement, 'clientWidth');
    Reflect.deleteProperty(document.documentElement, 'clientHeight');
    setViewportSize(1024, 768);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function renderLayoutProbe() {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches:
          (query.includes('max-width') && window.innerWidth < 600) ||
          (query.includes('max-height') && window.innerHeight < 480),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root?.render(<LayoutProbe />));
  }

  it('switches an unfolded Android foldable into the desktop renderer at 600px+ width', () => {
    setNavigatorIdentity(
      'Mozilla/5.0 (Linux; Android 15; PKH110) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36',
      true
    );
    setViewportSize(404, 900);
    renderLayoutProbe();

    expect(container?.textContent).toBe('mobile:full');

    // Unfolding an OPPO/Samsung/Huawei book-style foldable crosses 600dp with
    // full height, switching to the side-by-side desktop layout.
    setViewportSize(700, 820);
    flushSync(() => window.dispatchEvent(new Event('resize')));

    expect(container?.textContent).toBe('desktop:full');
  });

  it('keeps a landscape slab phone on the mobile renderer when height is below 480px', () => {
    setNavigatorIdentity(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'
    );
    setViewportSize(430, 932);
    renderLayoutProbe();

    expect(container?.textContent).toBe('mobile:full');

    // Rotated sideways, a slab phone is wide enough (>600px) but too short
    // (<480px) for a usable two-pane desktop layout.
    setViewportSize(932, 430);
    flushSync(() => window.dispatchEvent(new Event('resize')));

    expect(container?.textContent).toBe('mobile:full');
  });

  it('uses the resized native document when innerWidth lags during a fold', () => {
    setNavigatorIdentity(
      'Mozilla/5.0 (Linux; Android 15; PKH110) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36'
    );
    Object.defineProperty(window, '__LODY_NATIVE__', { configurable: true, value: true });
    setViewportSize(594, 800);
    Object.defineProperty(document.documentElement, 'clientWidth', {
      configurable: true,
      value: 594,
    });
    Object.defineProperty(document.documentElement, 'clientHeight', {
      configurable: true,
      value: 800,
    });
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      }
    );
    renderLayoutProbe();
    expect(container?.textContent).toBe('mobile:full');
    Object.defineProperty(document.documentElement, 'clientWidth', {
      configurable: true,
      value: 749,
    });
    flushSync(() => observers.forEach((callback) => callback([], {} as ResizeObserver)));
    expect(container?.textContent).toBe('desktop:full');
  });

  it('keeps a portrait iPad on the desktop renderer at 744', () => {
    setNavigatorIdentity(
      'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'
    );
    setViewportSize(744, 1133);
    renderLayoutProbe();

    // iPad mini portrait (744pt) and larger tablets use the desktop renderer.
    expect(container?.textContent).toBe('desktop:full');
  });

  it('keeps a narrow desktop browser window on the compact desktop renderer', () => {
    setNavigatorIdentity(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140 Safari/537.36'
    );
    setViewportSize(560, 800);
    renderLayoutProbe();

    // A desktop-class device stays in the desktop family at every width —
    // resizing a browser window below the breakpoint takes the compact
    // presentation instead of remounting the mobile renderer.
    expect(container?.textContent).toBe('desktop:compact');
  });

  it('flips a narrow tablet viewport to the mobile renderer', () => {
    setNavigatorIdentity(
      'Mozilla/5.0 (Linux; Android 16; Pixel Tablet) AppleWebKit/537.36 Chrome/140 Safari/537.36'
    );
    setViewportSize(500, 800);
    renderLayoutProbe();

    // Split-view width on a touch tablet still gets the mobile renderer.
    expect(container?.textContent).toBe('mobile:full');
  });

  it('keeps the desktop renderer at every width inside the Electron shell', () => {
    setElectronShell(true);
    setNavigatorIdentity(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140 Safari/537.36'
    );
    setViewportSize(480, 800);
    renderLayoutProbe();

    // A narrow desktop window keeps the desktop layout family and switches to
    // the compact presentation instead of remounting the mobile renderer.
    expect(container?.textContent).toBe('desktop:compact');

    setViewportSize(1200, 800);
    flushSync(() => window.dispatchEvent(new Event('resize')));

    expect(container?.textContent).toBe('desktop:full');

    setViewportSize(400, 800);
    flushSync(() => window.dispatchEvent(new Event('resize')));

    expect(container?.textContent).toBe('desktop:compact');
  });
});
