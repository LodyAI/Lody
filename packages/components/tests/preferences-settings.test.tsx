// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider, createStore } from 'jotai';

import { GeneralSettingsComponent } from '../src/components/settings/general-setting';
import { EarlyAccessSection } from '../src/components/settings/about-setting';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { initI18n } from '../src/i18n';
import { settingContainerClass } from '../src/components/settings';
import { PlatformContext } from '@lody/platform/react';
import type { CloudApi, PlatformProvider } from '@lody/platform';
import { TEST_CLOUD_PLATFORM } from './test-platform';

const platform: PlatformProvider = {
  ...TEST_CLOUD_PLATFORM,
  cloudApi: {
    ...TEST_CLOUD_PLATFORM.cloudApi!,
    useQuery: (() => undefined) as CloudApi['useQuery'],
    useMutation: (() => async () => undefined) as CloudApi['useMutation'],
    useAction: (() => async () => undefined) as CloudApi['useAction'],
  },
};

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate: vi.fn() }),
  useNavigate: () => vi.fn(),
  useParams: () => ({ workspaceName: 'acme' }),
  useLocation: () => ({ pathname: '/acme/settings/preferences', search: {} }),
  useRouterState: () => ({ location: { pathname: '/acme/settings/preferences' } }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('Preferences page', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
  });

  async function render(node: React.ReactNode, mobile = false) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <PlatformContext.Provider value={platform}>
          <Provider store={createStore()}>
            {mobile ? (
              <ForceMobileLayoutProvider force>{node}</ForceMobileLayoutProvider>
            ) : (
              <ForceDesktopLayoutProvider>{node}</ForceDesktopLayoutProvider>
            )}
          </Provider>
        </PlatformContext.Provider>
      );
    });
  }

  const text = () => container!.textContent ?? '';

  it('starts with appearance', async () => {
    await render(<GeneralSettingsComponent />);

    expect(container!.querySelector('section header p')?.textContent).toBe('Appearance');
    expect(text()).toContain('Theme');
    expect(text()).toContain('Language');
    // Appearance shares the page column; a nested column would narrow and centre it.
    const columns = [...container!.querySelectorAll<HTMLElement>('div')].filter(
      (node) => node.className === settingContainerClass
    );
    expect(columns).toHaveLength(1);
  });

  it('keeps rarely changed settings folded under Advanced', async () => {
    await render(<GeneralSettingsComponent />);

    expect(text()).not.toContain('Font ligatures');
    expect(text()).not.toContain('Clear local cache');
    const advanced = [...container!.querySelectorAll('button')].find(
      (button) => button.textContent === 'Advanced'
    );
    expect(advanced?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => advanced?.click());
    expect(text()).toContain('Font ligatures');
    expect(text()).toContain('Clear local cache');
  });

  it('moves the experimental switch to About', async () => {
    await render(<GeneralSettingsComponent />);
    const advanced = [...container!.querySelectorAll('button')].find(
      (button) => button.textContent === 'Advanced'
    );
    await act(async () => advanced?.click());
    expect(text()).not.toContain('Enable experimental features');

    await act(async () => root?.unmount());
    container?.remove();
    await render(<EarlyAccessSection />);
    expect(text()).toContain('Early access');
    expect(text()).toContain('Enable experimental features');
  });

  it('includes appearance on the mobile Preferences page', async () => {
    await render(<GeneralSettingsComponent />, true);

    expect(text()).toContain('Theme');
    expect(text()).toContain('Language');
    expect(text()).toContain('Font ligatures');
  });
});
