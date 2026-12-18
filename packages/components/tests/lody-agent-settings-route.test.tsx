// @vitest-environment jsdom
import { act, createElement } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerState = vi.hoisted(() => ({
  workspaceName: 'acme',
  pathname: '/acme/settings/lody-agent',
  navigateProps: null as Record<string, unknown> | null,
  navigateMock: vi.fn(),
  isMobile: true,
}));

vi.mock('@tanstack/react-router', () => ({
  createLazyFileRoute: () => (options: { component: () => ReactNode }) => ({
    ...options,
    useParams: () => routerState,
  }),
  createFileRoute: () => (options: { component: () => ReactNode }) => ({
    ...options,
    useParams: () => routerState,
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
  developerModeEnabledAtom,
  lodyAgentBetaEnabledAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
} from '../src/atoms/settings';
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
    store.set(settingsDialogOpenAtom, false);
    store.set(settingsActiveTabAtom, 'preferences');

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
    store.set(settingsDialogOpenAtom, false);
    store.set(settingsActiveTabAtom, 'preferences');

    act(() =>
      root.render(createElement(Provider, { store }, createElement(SettingsLayoutComponent)))
    );

    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('lody-agent');
  });
});
