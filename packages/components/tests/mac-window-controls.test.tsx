// @vitest-environment jsdom
import { createStore, Provider } from 'jotai';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  compactDesktopLayoutAtom,
  mainPageAtWindowEdgeAtom,
  railFullPageActiveAtom,
  zenLayoutModeAtom,
} from '../src/atoms/layout-state';
import { botModeBetaEnabledAtom, developerModeEnabledAtom } from '../src/atoms/settings';
import { sidebarCollapsedAtom } from '../src/atoms/sidebar-state';
import { useMacWindowControlsOverPage } from '../src/hooks/use-mac-window-controls';

type Host = { __LODY_ELECTRON__?: boolean; __LODY_PLATFORM__?: { os?: string } };
const host = window as Host;
let root: Root | null = null;

describe('room for the macOS window buttons', () => {
  beforeEach(() => {
    host.__LODY_ELECTRON__ = true;
    host.__LODY_PLATFORM__ = { os: 'darwin' };
  });
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    delete host.__LODY_ELECTRON__;
    delete host.__LODY_PLATFORM__;
    window.localStorage.clear();
  });

  function setup() {
    const store = createStore();
    store.set(sidebarCollapsedAtom, true);
    let latest: boolean | undefined;
    function Probe() {
      latest = useMacWindowControlsOverPage();
      return null;
    }
    root = createRoot(document.createElement('div'));
    act(() =>
      root?.render(
        <Provider store={store}>
          <Probe />
        </Provider>
      )
    );
    return { store, reserved: () => latest };
  }

  it('is left to the navigation rail while the rail stands beside the page', () => {
    const { store, reserved } = setup();
    expect(reserved()).toBe(true);
    expect(store.get(mainPageAtWindowEdgeAtom)).toBe(true);

    act(() => {
      store.set(developerModeEnabledAtom, true);
      store.set(botModeBetaEnabledAtom, true);
    });
    expect(reserved()).toBe(false);
    expect(store.get(mainPageAtWindowEdgeAtom)).toBe(true);

    act(() => {
      store.set(sidebarCollapsedAtom, false);
      store.set(railFullPageActiveAtom, true);
    });
    expect(store.get(mainPageAtWindowEdgeAtom)).toBe(true);

    act(() => store.set(railFullPageActiveAtom, false));
    expect(store.get(mainPageAtWindowEdgeAtom)).toBe(false);

    act(() => store.set(zenLayoutModeAtom, true));
    expect(reserved()).toBe(true);
    act(() => store.set(zenLayoutModeAtom, false));
    expect(reserved()).toBe(false);

    act(() => store.set(compactDesktopLayoutAtom, true));
    expect(reserved()).toBe(true);
  });

  it('is never needed outside macOS', () => {
    host.__LODY_PLATFORM__ = { os: 'win32' };
    expect(setup().reserved()).toBe(false);
  });
});
