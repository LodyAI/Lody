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

import { annualReviewOpenAtom } from '../src/atoms/annual-review';
import { currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import { AnnualReviewDialog } from '../src/components/annual-review/annual-review-dialog';
import { initI18n } from '../src/i18n';
import { Route as AnnualReviewRoute } from '../src/routes/$workspaceName/_auth/annual-review';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Shell() {
  const slug = useAtomValue(currentWorkspaceSlugAtom);
  return (
    <main data-workspace={slug}>
      <Outlet />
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
    await initI18n('en');
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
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

  it('closes when the browser goes back underneath it', async () => {
    const { store } = await openApp(root, '/acme/today');
    await act(async () => store.set(annualReviewOpenAtom, true));
    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(store.get(annualReviewOpenAtom)).toBe(false);
  });
});
