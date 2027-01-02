// @vitest-environment jsdom
import { act, createElement } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerState = vi.hoisted(() => ({
  workspaceName: 'acme',
  pathname: '/acme/settings/lody-agent',
  search: {} as { machine?: string },
  navigateProps: null as Record<string, unknown> | null,
  navigateMock: vi.fn(),
  isMobile: true,
}));

vi.mock('@tanstack/react-router', () => ({
  createLazyFileRoute: () => (options: { component: () => ReactNode }) => ({
    ...options,
    useParams: () => routerState,
    useSearch: () => routerState.search,
  }),
  createFileRoute: () => (options: { component: () => ReactNode }) => ({
    ...options,
    useParams: () => routerState,
    useSearch: () => routerState.search,
  }),
  Navigate: (props: Record<string, unknown>) => {
    routerState.navigateProps = props;
    return createElement('p', null, `redirect:${String(props.to)}`);
  },
  Outlet: () => createElement('p', null, 'settings-outlet'),
  useLocation: () => ({
    pathname: routerState.pathname,
    search: {},
    searchStr: '',
    hash: '',
  }),
  useNavigate: () => routerState.navigateMock,
  useRouter: () => ({ navigate: routerState.navigateMock }),
}));

vi.mock('../src/hooks/use-mobile', () => ({
  useIsMobile: () => routerState.isMobile,
}));

vi.mock('../src/components/harness/workspace-harness', () => ({
  WorkspaceHarness: () => createElement('p', null, 'workspace-harness'),
}));

import {
  botModeBetaEnabledAtom,
  developerModeEnabledAtom,
  lodyAgentBetaEnabledAtom,
  navigateDesktopSettingsAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsSelectedMachineIdAtom,
} from '../src/atoms/settings';
import { currentWorkspaceSlugAtom } from '../src/atoms';
import { useOpenSettings } from '../src/hooks/use-open-settings';
import { LodyAgentSettingsRoute } from '../src/routes/$workspaceName/_auth/settings/lody-agent.lazy';
import { SettingsLayoutComponent } from '../src/routes/$workspaceName/_auth/settings';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('LodyAgentSettingsRoute', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    localStorage.clear();
    await initI18n('en');
    routerState.navigateProps = null;
    routerState.navigateMock.mockReset();
    routerState.pathname = '/acme/settings/lody-agent';
    routerState.search = {};
    routerState.isMobile = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it.each([
    ['default off', false, false],
    ['developer mode only', true, false],
    ['beta opt-in without developer mode', false, true],
  ])('redirects direct /settings/lody-agent visits to agents when %s', (_label, devMode, beta) => {
    const store = createStore();
    store.set(developerModeEnabledAtom, devMode);
    store.set(lodyAgentBetaEnabledAtom, beta);

    act(() =>
      root.render(createElement(Provider, { store }, createElement(LodyAgentSettingsRoute)))
    );

    expect(container.textContent).toBe('redirect:/$workspaceName/settings/agents');
    expect(routerState.navigateProps).toEqual({
      to: '/$workspaceName/settings/agents',
      params: { workspaceName: 'acme' },
      search: expect.any(Function),
      replace: true,
    });
  });

  it('renders WorkspaceHarness when Lody Agent is enabled', () => {
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);

    act(() =>
      root.render(createElement(Provider, { store }, createElement(LodyAgentSettingsRoute)))
    );

    expect(container.textContent).toBe('workspace-harness');
    expect(routerState.navigateProps).toBeNull();
  });

  it('redirects desktop direct /settings/lody-agent visits to the Agents modal tab when disabled', () => {
    routerState.isMobile = false;
    const store = createStore();
    store.set(developerModeEnabledAtom, false);
    store.set(lodyAgentBetaEnabledAtom, false);

    act(() =>
      root.render(createElement(Provider, { store }, createElement(SettingsLayoutComponent)))
    );

    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('agents');
    expect(routerState.navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/$workspaceName/chat',
        params: { workspaceName: 'acme' },
        replace: true,
      })
    );
  });

  it('opens the Lody Agent modal tab on desktop direct /settings/lody-agent visits when enabled', () => {
    routerState.isMobile = false;
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);

    act(() =>
      root.render(createElement(Provider, { store }, createElement(SettingsLayoutComponent)))
    );

    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('lody-agent');
  });

  it.each([
    [false, false, 'agents'],
    [true, false, 'agents'],
    [false, true, 'agents'],
    [true, true, 'bot'],
  ])(
    'opens the permitted desktop Bot settings tab (developer=%s, beta=%s)',
    (devMode, beta, tab) => {
      routerState.isMobile = false;
      routerState.pathname = '/acme/settings/bot';
      const store = createStore();
      store.set(developerModeEnabledAtom, devMode);
      store.set(botModeBetaEnabledAtom, beta);

      act(() =>
        root.render(createElement(Provider, { store }, createElement(SettingsLayoutComponent)))
      );

      expect(store.get(settingsDialogOpenAtom)).toBe(true);
      expect(store.get(settingsActiveTabAtom)).toBe(tab);
      expect(routerState.navigateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          to: '/$workspaceName/chat',
          params: { workspaceName: 'acme' },
          replace: true,
        })
      );
    }
  );

  it('syncs ?machine=<id> into settingsSelectedMachineIdAtom on mobile direct /settings/lody-agent visits', () => {
    routerState.isMobile = true;
    routerState.search = { machine: 'machine-mobile-2' };
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);

    act(() =>
      root.render(createElement(Provider, { store }, createElement(LodyAgentSettingsRoute)))
    );

    expect(container.textContent).toBe('workspace-harness');
    expect(store.get(settingsSelectedMachineIdAtom)).toBe('machine-mobile-2');
  });

  it('leaves an existing desktop modal location to the parent settings route', () => {
    routerState.isMobile = false;
    routerState.search = { machine: 'route-machine' };
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);
    store.set(navigateDesktopSettingsAtom, {
      tab: 'agents',
      machineId: 'selected-machine' as never,
    });

    act(() =>
      root.render(createElement(Provider, { store }, createElement(LodyAgentSettingsRoute)))
    );

    expect(store.get(settingsSelectedMachineIdAtom)).toBe('selected-machine');
    expect(store.get(settingsActiveTabAtom)).toBe('agents');
  });

  it('forwards machineId in search params when opening lody-agent settings on mobile', () => {
    routerState.isMobile = true;
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);
    store.set(currentWorkspaceSlugAtom, 'acme');

    let triggerOpen!: () => void;
    function HarnessOpener() {
      const { openSettings } = useOpenSettings();
      triggerOpen = () => openSettings('lody-agent', { machineId: 'machine-mobile-3' as never });
      return null;
    }

    act(() => root.render(createElement(Provider, { store }, createElement(HarnessOpener))));
    act(() => triggerOpen());

    expect(routerState.navigateMock).toHaveBeenCalledWith({
      to: '/$workspaceName/settings/lody-agent',
      params: { workspaceName: 'acme' },
      search: { machine: 'machine-mobile-3' },
    });
  });
});
