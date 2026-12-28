// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider, useAtomValue } from 'jotai';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/hooks/use-since-you-came', () => ({
  useSinceYouCame: () => ({ status: 'empty' }),
}));
vi.mock('../src/hooks/use-plaintext-copy', () => ({
  usePlaintextCopy: () => ({ run: async () => undefined }),
}));

import { annualReviewOpenAtom, openAnnualReviewAtom } from '../src/atoms/annual-review';
import { currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import { AnnualReviewDialog } from '../src/components/annual-review/annual-review-dialog';
import { AppCommands } from '../src/components/app-commands';
import { initI18n } from '../src/i18n';
import { commands } from '../src/lib/commands';
import { Route as AnnualReviewRoute } from '../src/routes/$workspaceName/_auth/annual-review';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Shell() {
  const slug = useAtomValue(currentWorkspaceSlugAtom);
  return (
    <main data-workspace={slug}>
      <Outlet />
      <AppCommands />
      <AnnualReviewDialog />
    </main>
  );
}

async function openApp(root: Root, path: string) {
  const store = createStore();
  const shell = createRootRoute({ component: Shell });
  const page = (at: string) =>
    createRoute({ getParentRoute: () => shell, path: at, component: () => <p>{at}</p> });
  const story = createRoute({
    getParentRoute: () => shell,
    path: '/$workspaceName/annual-review',
    component: AnnualReviewRoute.options.component,
  });
  const history = createMemoryHistory({ initialEntries: [path] });
  const router = createRouter({
    routeTree: shell.addChildren([
      page('/$workspaceName/chat'),
      page('/$workspaceName/today'),
      story,
    ]),
    history,
  });
  vi.spyOn(AnnualReviewRoute, 'useParams').mockReturnValue({ workspaceName: 'acme' });
  await act(async () => {
    root.render(
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>
    );
    await router.load();
  });
  return { store, router };
}

const sheet = () => document.querySelector('[role="dialog"]');
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent) === name
  )!;

describe('Since you came', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 18) });
    await initI18n('en');
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('opens over the page someone is on and gives that page back', async () => {
    const { store, router } = await openApp(root, '/acme/today');
    expect(sheet()).toBeNull();

    await act(async () => store.set(annualReviewOpenAtom, true));
    expect(sheet()).not.toBeNull();
    expect(router.state.location.pathname).toBe('/acme/today');
    expect(container.textContent).toContain('/$workspaceName/today');

    await act(async () => button('Close').click());
    expect(store.get(annualReviewOpenAtom)).toBe(false);
    expect(router.state.location.pathname).toBe('/acme/today');
  });

  it('opens over the landing from its old address, leaving no blank page to go back to', async () => {
    const { store, router } = await openApp(root, '/acme/annual-review');
    expect(sheet()).not.toBeNull();
    expect(store.get(annualReviewOpenAtom)).toBe(true);
    expect(router.state.location.pathname).toBe('/acme/chat');
    expect(router.history.length).toBe(1);
  });

  it('opens from the command in December and January', async () => {
    const { store } = await openApp(root, '/acme/today');
    await act(async () => store.set(currentWorkspaceSlugAtom, 'acme'));
    await act(async () => void commands.execute('annualReview.open'));
    expect(store.get(annualReviewOpenAtom)).toBe(true);
  });

  it('is gone for the rest of the year', async () => {
    vi.setSystemTime(new Date(2027, 1, 1));
    const { store, router } = await openApp(root, '/acme/annual-review');
    expect(router.state.location.pathname).toBe('/acme/chat');
    expect(store.get(annualReviewOpenAtom)).toBe(false);
    expect(sheet()).toBeNull();
    expect(commands.get('annualReview.open')).toBeUndefined();
  });

  it('closes when the browser goes back underneath it', async () => {
    const { store } = await openApp(root, '/acme/today');
    await act(async () => store.set(annualReviewOpenAtom, true));
    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(store.get(annualReviewOpenAtom)).toBe(false);
  });

  describe('the dive', () => {
    let frames: FrameRequestCallback[] = [];
    let clock = 0;
    const play = async (ms: number) => {
      for (let t = 0; t < ms; t += 40) {
        clock += 40;
        const due = frames;
        frames = [];
        await act(async () => due.forEach((frame) => frame(clock)));
      }
    };
    const water = () => document.querySelector('[data-part="dive"]');
    const isHidden = () => {
      const { opacity, clipPath } = (sheet() as HTMLElement).style;
      return opacity === '0' || clipPath !== '';
    };

    beforeEach(() => {
      frames = [];
      clock = 0;
      const gl = new Proxy({} as Record<string, unknown>, {
        get: (_target, name) =>
          name === 'getExtension' || name === 'getUniformLocation' ? () => null : () => true,
      });
      vi.stubGlobal('WebGL2RenderingContext', class {});
      vi.stubGlobal('matchMedia', () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }));
      vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
      vi.stubGlobal('cancelAnimationFrame', () => {});
      vi.spyOn(performance, 'now').mockImplementation(() => clock);
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(gl as never);
    });
    afterEach(() => vi.unstubAllGlobals());

    it('hides the sheet only until light reaches it, and leaves nothing behind', async () => {
      const { store } = await openApp(root, '/acme/today');
      await act(async () => store.set(openAnnualReviewAtom));
      expect(water()).not.toBeNull();
      expect(isHidden()).toBe(true);
      await play(4600);
      expect(isHidden()).toBe(false);
      expect(water()).toBeNull();

      await act(async () => button('Close').click());
      expect(store.get(annualReviewOpenAtom)).toBe(false);
      expect(water()).not.toBeNull();
      await play(1200);
      expect(water()).toBeNull();
    });

    /* Browsers without a graphics card, or busy ones, draw a frame now and then. */
    it('lets a stalling machine see the light spread instead of cutting to the page', async () => {
      const { store } = await openApp(root, '/acme/today');
      await act(async () => store.set(openAnnualReviewAtom));
      const seen: number[] = [];
      for (let i = 0; i < 60 && water(); i += 1) {
        clock += 480;
        const due = frames;
        frames = [];
        await act(async () => due.forEach((frame) => frame(clock)));
        seen.push(
          parseFloat(
            (sheet() as HTMLElement).style.clipPath.match(/circle\(([\d.]+)/)?.[1] ?? 'NaN'
          )
        );
      }
      expect(water()).toBeNull();
      const rings = seen.filter((ring) => ring > 0);
      const { innerWidth, innerHeight } = window;
      expect(rings.at(-1)).toBeGreaterThan(Math.hypot(innerWidth, innerHeight) / 4);
      expect(clock).toBeLessThan(12_000);
    });

    it('keeps the sheet and the dark behind it until the water has covered the page', async () => {
      type Running = { finish: () => void; finished: Promise<void> };
      const running = new Map<Element, Running>();
      const { getAnimations } = Element.prototype;
      vi.stubGlobal('BASE_UI_ANIMATIONS_DISABLED', false);
      Element.prototype.getAnimations = function (this: Element) {
        return (running.has(this) ? [running.get(this)] : []) as Animation[];
      };
      Element.prototype.animate = function (this: Element) {
        let finish = () => {};
        const finished = new Promise<void>((resolve) => (finish = resolve));
        running.set(this, { finish, finished });
        return running.get(this) as unknown as Animation;
      };
      try {
        const { store } = await openApp(root, '/acme/today');
        await act(async () => store.set(openAnnualReviewAtom));
        await play(4600);
        await act(async () => button('Close').click());
        const dim = () => document.querySelector<HTMLElement>('[data-part="dim"]');

        /* The clock runs on while hardly a frame is drawn. */
        clock += 2000;
        await play(80);
        expect(water()).not.toBeNull();
        expect(sheet()).not.toBeNull();
        expect(Number(dim()!.style.opacity)).toBe(1);

        await play(1600);
        expect(water()).toBeNull();
        expect(sheet()).toBeNull();
      } finally {
        Reflect.deleteProperty(Element.prototype, 'animate');
        Element.prototype.getAnimations = getAnimations;
      }
    });

    it('turns round under water when it is opened again before it has closed', async () => {
      const { store } = await openApp(root, '/acme/today');
      await act(async () => store.set(openAnnualReviewAtom));
      await play(4600);
      await act(async () => button('Close').click());
      await play(600);
      const under = water();
      await act(async () => store.set(openAnnualReviewAtom));
      expect(water()).toBe(under);
      await play(4600);
      expect(water()).toBeNull();
      expect(isHidden()).toBe(false);
    });

    it('shows the sheet at once when the water is lost half way', async () => {
      const { store } = await openApp(root, '/acme/today');
      await act(async () => store.set(openAnnualReviewAtom));
      await play(200);
      expect(isHidden()).toBe(true);
      await act(async () => water()!.dispatchEvent(new Event('webglcontextlost')));
      expect(isHidden()).toBe(false);
      expect(water()).toBeNull();
    });

    it('shows the sheet when there is no water to be had', async () => {
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
      const { store } = await openApp(root, '/acme/today');
      await act(async () => store.set(openAnnualReviewAtom));
      expect(water()).toBeNull();
      expect(isHidden()).toBe(false);
    });
  });
});
