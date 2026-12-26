// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ client: {}, capture: vi.fn(), fetchItems: vi.fn() }));

vi.mock('@/lib/posthog-context', () => ({ usePostHog: () => mocks.client }));
vi.mock('@/lib/posthog-analytics', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  capturePostHogEvent: (_client: unknown, event: string, properties: unknown) =>
    mocks.capture(event, properties),
}));
vi.mock('@/lib/github-token', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withGitHubTokenRetry: () => mocks.fetchItems(),
}));

import { currentWorkspaceIdAtom } from '../src/atoms';
import {
  __resetIssuePrFetchFreshnessForTests,
  useRepoIssuesAndPRs,
} from '../src/components/mentions/issue-pr-hash-mention';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  __resetIssuePrFetchFreshnessForTests();
  vi.clearAllMocks();
});

it.each([
  { isPublic: true, fails: false },
  { isPublic: true, fails: true },
  { isPublic: false, fails: false },
  { isPublic: false, fails: true },
])('fetch analytics never identify the repository (%o)', async ({ isPublic, fails }) => {
  if (fails) mocks.fetchItems.mockRejectedValue(new Error('synthetic failure'));
  else mocks.fetchItems.mockResolvedValue([]);
  const store = createStore();
  store.set(currentWorkspaceIdAtom, 'workspace-test' as never);
  function Probe() {
    const { refresh } = useRepoIssuesAndPRs('synthetic-owner/synthetic-repo', isPublic);
    return createElement('button', { onClick: () => void refresh({ force: true }) });
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(createElement(Provider, { store }, createElement(Probe))));
  await act(async () => container.querySelector('button')!.click());

  const events = mocks.capture.mock.calls;
  expect(events.map(([event]) => event)).toEqual(
    expect.arrayContaining([
      'mention/issue_pr/fetch_start',
      `mention/issue_pr/fetch_${fails ? 'error' : 'success'}`,
    ])
  );
  for (const [, properties] of events) {
    expect(properties).not.toHaveProperty('repo');
    expect(JSON.stringify(properties)).not.toContain('synthetic-');
    expect(properties).toMatchObject({ repoIsPublic: isPublic });
  }
  act(() => root.unmount());
});
