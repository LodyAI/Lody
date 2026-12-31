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

  describe('ambient audio', () => {
    function createFakeAudioContext(
      initialState: AudioContextState = 'running',
      autoResume = true
    ) {
      const contexts: FakeAudioContext[] = [];

      class FakeParam {
        value = 0;
        events: Array<{ op: string; value: number; time: number }> = [];
        setValueAtTime(v: number, t: number) {
          this.value = v;
          this.events.push({ op: 'set', value: v, time: t });
        }
        linearRampToValueAtTime(v: number, t: number) {
          this.value = v;
          this.events.push({ op: 'linear', value: v, time: t });
        }
        exponentialRampToValueAtTime(v: number, t: number) {
          this.value = v;
          this.events.push({ op: 'exp', value: v, time: t });
        }
        cancelScheduledValues() {
          this.events.push({ op: 'cancel', value: this.value, time: 0 });
        }
      }

      class FakeOscillator {
        type: OscillatorType = 'sine';
        frequency = new FakeParam();
        started = false;
        stopped = false;
        onended: (() => void) | null = null;
        connect() {}
        disconnect() {}
        start() {
          this.started = true;
        }
        stop() {
          this.stopped = true;
        }
      }

      class FakeGain {
        gain = new FakeParam();
        connect() {}
        disconnect() {}
      }

      class FakeFilter {
        type: BiquadFilterType = 'lowpass';
        frequency = new FakeParam();
        connect() {}
        disconnect() {}
      }

      class FakeAudioContext {
        state: AudioContextState = initialState;
        currentTime = 0;
        destination = {};
        closed = false;
        gains: FakeGain[] = [];
        oscillators: FakeOscillator[] = [];
        resumeImpl: () => Promise<void> = async () => {
          if (autoResume) this.state = 'running';
        };
        constructor() {
          contexts.push(this);
        }
        createGain() {
          const g = new FakeGain();
          this.gains.push(g);
          return g;
        }
        createOscillator() {
          const osc = new FakeOscillator();
          this.oscillators.push(osc);
          return osc;
        }
        createBiquadFilter() {
          return new FakeFilter();
        }
        resume() {
          return this.resumeImpl();
        }
        close() {
          this.closed = true;
          this.state = 'closed';
          return Promise.resolve();
        }
      }

      return { contexts, FakeAudioContext };
    }

    beforeEach(() => {
      vi.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
        now: new Date(2026, 11, 18),
      });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('starts the ambient pad on open, toggles mute, and fades out to close', async () => {
      const { contexts, FakeAudioContext } = createFakeAudioContext('running');
      vi.stubGlobal('AudioContext', FakeAudioContext);

      const { store } = await openApp(root, '/acme/today');
      expect(contexts).toHaveLength(0);

      await act(async () => store.set(annualReviewOpenAtom, true));
      expect(contexts).toHaveLength(1);
      const ctx = contexts[0]!;
      const master = ctx.gains[0]!;
      // First chord schedules 4 pad oscillators and fades master up.
      expect(ctx.oscillators).toHaveLength(4);
      expect(master.gain.value).toBe(1);

      // Next bar schedules 4 more oscillators after 2800ms.
      await act(async () => vi.advanceTimersByTime(2800));
      expect(ctx.oscillators).toHaveLength(8);

      // Mute fades gain down and pauses further bars.
      await act(async () => button('Mute sound').click());
      expect(master.gain.value).toBe(0);
      expect(button('Unmute sound')).toBeDefined();
      await act(async () => vi.advanceTimersByTime(5600));
      expect(ctx.oscillators).toHaveLength(8);

      // Unmute ramps back up, schedules a bar, and plays the 6-note chime.
      await act(async () => button('Unmute sound').click());
      expect(master.gain.value).toBe(1);
      expect(button('Mute sound')).toBeDefined();
      expect(ctx.oscillators).toHaveLength(18); // +4 pad +6 chime

      // Closing fades out and closes the AudioContext after the grace period.
      await act(async () => button('Close').click());
      expect(master.gain.value).toBe(0);
      expect(ctx.closed).toBe(false);
      await act(async () => vi.advanceTimersByTime(500));
      expect(ctx.closed).toBe(true);
    });

    it('cancels pending close when reopened before fade-out finishes', async () => {
      const { contexts, FakeAudioContext } = createFakeAudioContext('running');
      vi.stubGlobal('AudioContext', FakeAudioContext);

      const { store } = await openApp(root, '/acme/today');
      await act(async () => store.set(annualReviewOpenAtom, true));
      const ctx = contexts[0]!;

      await act(async () => button('Close').click());
      await act(async () => vi.advanceTimersByTime(200));
      expect(ctx.closed).toBe(false);

      await act(async () => store.set(annualReviewOpenAtom, true));
      await act(async () => vi.advanceTimersByTime(1000));
      expect(contexts).toHaveLength(1);
      expect(ctx.closed).toBe(false);
      expect(ctx.gains[0]!.gain.value).toBe(1);
    });

    it('waits for a user gesture when autoplay starts suspended and cleans up on close', async () => {
      const { contexts, FakeAudioContext } = createFakeAudioContext('suspended', false);
      vi.stubGlobal('AudioContext', FakeAudioContext);

      const { store } = await openApp(root, '/acme/today');
      await act(async () => store.set(annualReviewOpenAtom, true));
      const ctx = contexts[0]!;
      expect(ctx.oscillators).toHaveLength(0);

      // Closing before any gesture prevents a late pointerdown from starting audio.
      await act(async () => button('Close').click());
      ctx.resumeImpl = async () => {
        ctx.state = 'running';
      };
      await act(async () => window.dispatchEvent(new Event('pointerdown')));
      expect(ctx.oscillators).toHaveLength(0);

      // Wait for context close, reopen, and unlock on first gesture.
      await act(async () => vi.advanceTimersByTime(500));
      expect(ctx.closed).toBe(true);

      await act(async () => store.set(annualReviewOpenAtom, true));
      const reopened = contexts[1]!;
      expect(reopened.oscillators).toHaveLength(0);
      reopened.resumeImpl = async () => {
        reopened.state = 'running';
      };
      await act(async () => window.dispatchEvent(new Event('keydown')));
      expect(reopened.oscillators).toHaveLength(4);
    });

    it('fails silently when AudioContext construction throws', async () => {
      class ThrowingAudioContext {
        constructor() {
          throw new Error('blocked');
        }
      }
      vi.stubGlobal('AudioContext', ThrowingAudioContext);

      const { store } = await openApp(root, '/acme/today');
      await act(async () => store.set(annualReviewOpenAtom, true));
      expect(sheet()).not.toBeNull();
      await act(async () => button('Mute sound').click());
      expect(button('Unmute sound')).toBeDefined();
      await act(async () => button('Close').click());
      expect(store.get(annualReviewOpenAtom)).toBe(false);
    });
  });
});
