// @vitest-environment jsdom
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GitHubCheckRunsSummary,
  GitHubPullRequestDetails,
  GitHubPullRequestFile,
  GitHubReview,
  GitHubReviewThread,
} from '@lody/shared';

import {
  PrTabView,
  type PrTabViewData,
  type PrTabViewProps,
  type PrTabViewState,
} from '../src/components/sessions/pr-tab-view';
import { PrMergeButton } from '../src/components/sessions/pr-merge-button';
import { PrLinkProvider, type PrLinkTarget } from '../src/components/ai-gui/pr-link-context';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();

const pullRequest: GitHubPullRequestDetails = {
  number: 42,
  nodeId: 'PR_kwDO_test',
  title: 'Fix refresh button',
  body: '',
  state: 'open',
  merged: false,
  draft: false,
  htmlUrl: 'https://github.com/loro-dev/lody/pull/42',
  baseRef: 'main',
  headRef: 'fix/pr-refresh-button',
  headSha: 'abc123',
  user: null,
  createdAt: '2026-05-04T00:00:00.000Z',
  updatedAt: '2026-05-04T00:05:00.000Z',
  mergedAt: null,
  closedAt: null,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  commits: 1,
  mergeable: true,
  mergeableState: 'clean',
};

const checkRuns: GitHubCheckRunsSummary = {
  status: 'none',
  conclusion: null,
  total: 0,
  runs: [],
};

const data: PrTabViewData = {
  pullRequest,
  reviewThreads: [],
  reviews: [],
  issueComments: [],
  checkRuns,
};

describe('PrTabView refresh button', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  const renderView = (props: {
    state: PrTabViewState;
    isRefreshing?: boolean;
    data?: PrTabViewData | null;
  }) => {
    const onRefresh = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        withTestI18n(
          createElement(PrTabView, {
            repoFullName: 'loro-dev/lody',
            prNumber: 42,
            state: props.state,
            data: 'data' in props ? props.data : data,
            isRefreshing: props.isRefreshing,
            onRefresh,
          }),
          testI18n
        )
      );
    });

    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
    if (!button) {
      throw new Error('Expected refresh button to be rendered');
    }
    return { button, onRefresh };
  };

  it('shows GitHub stack layers in order with their statuses and links', () => {
    renderView({
      state: 'ready',
      data: {
        ...data,
        pullRequest: {
          ...pullRequest,
          stack: {
            number: 7,
            position: 2,
            size: 2,
            baseRef: 'main',
            pullRequests: [
              { number: 41, title: 'Foundation', state: 'closed', draft: false, merged: true },
              { number: 42, title: 'Feature', state: 'open', draft: false, merged: false },
            ],
          },
        },
      },
    });
    const stack = container?.querySelector('section[aria-label="Pull request stack"]');
    expect(stack?.textContent).toContain('2 / 2');
    expect(stack?.querySelector('a[aria-label="Merged: Foundation #41"] svg')).not.toBeNull();
    expect(
      stack?.querySelector('a[aria-label="Open: Feature #42"][aria-current="page"] svg')
    ).not.toBeNull();
    expect(
      Array.from(stack?.querySelectorAll('li a') ?? []).map((a) => a.getAttribute('href'))
    ).toEqual([
      'https://github.com/loro-dev/lody/pull/42',
      'https://github.com/loro-dev/lody/pull/41',
    ]);
    expect(stack?.textContent).toContain('Merge this stack on GitHub.');
  });

  it('opens stacked PR layers in the PR panel on primary click and leaves modifier clicks external', () => {
    const opened: PrLinkTarget[] = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        withTestI18n(
          createElement(
            PrLinkProvider,
            { onOpenPrTab: (target) => opened.push(target) },
            createElement(PrTabView, {
              repoFullName: 'loro-dev/lody',
              prNumber: 42,
              state: 'ready',
              data: {
                ...data,
                pullRequest: {
                  ...pullRequest,
                  stack: {
                    number: 7,
                    position: 2,
                    size: 2,
                    baseRef: 'main',
                    pullRequests: [
                      {
                        number: 41,
                        title: 'Foundation',
                        state: 'closed',
                        draft: false,
                        merged: true,
                      },
                      { number: 42, title: 'Feature', state: 'open', draft: false, merged: false },
                    ],
                  },
                },
              },
            })
          ),
          testI18n
        )
      );
    });

    const foundationLink = container.querySelector<HTMLAnchorElement>(
      'a[aria-label="Merged: Foundation #41"]'
    )!;
    const modEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
      metaKey: true,
    });
    flushSync(() => {
      foundationLink.dispatchEvent(modEvent);
    });
    expect(modEvent.defaultPrevented).toBe(false);
    expect(opened).toEqual([]);

    const primaryEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    flushSync(() => {
      foundationLink.dispatchEvent(primaryEvent);
    });
    expect(primaryEvent.defaultPrevented).toBe(true);
    expect(opened).toEqual([{ provider: 'github', repoFullName: 'loro-dev/lody', prNumber: 41 }]);
  });

  it('keeps the top refresh button clickable while the initial load is spinning', () => {
    const { button, onRefresh } = renderView({ state: 'loading', data: null });

    expect(button.disabled).toBe(false);
    expect(button.querySelector('[data-slot="icon-spinner"][data-spinning="true"]')).not.toBeNull();

    flushSync(() => {
      button.click();
    });

    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

const hunk = [
  '@@ -10,6 +10,8 @@ export function load() {',
  '   const a = 1;',
  '   const b = 2;',
  '-  const c = a + b;',
  '+  const c = add(a, b);',
  '+  const d = c * 2;',
  '   return d;',
].join('\n');

function makeThread(overrides: Partial<GitHubReviewThread> = {}): GitHubReviewThread {
  return {
    id: 7,
    anchor: { path: 'src/load.ts', line: 15, side: 'RIGHT', startLine: null, startSide: null },
    comments: [
      {
        id: 70,
        nodeId: 'RC_70',
        pullRequestReviewId: 9,
        body: 'Why double it?',
        path: 'src/load.ts',
        commitId: 'abc123',
        originalCommitId: 'abc123',
        diffHunk: hunk,
        subjectType: 'line',
        user: { login: 'bob', id: 2, avatarUrl: '', htmlUrl: 'https://github.com/bob' },
        authorAssociation: 'MEMBER',
        createdAt: '2026-05-04T00:10:00.000Z',
        updatedAt: '2026-05-04T00:10:00.000Z',
        htmlUrl: 'https://github.com/loro-dev/lody/pull/42#discussion_r70',
        line: 15,
        originalLine: 15,
        side: 'RIGHT',
        startLine: null,
        originalStartLine: null,
        startSide: null,
      },
    ],
    outdated: false,
    diffHunk: hunk,
    subjectType: 'line',
    ...overrides,
  };
}

describe('PrTabView document', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) flushSync(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
  });

  const render = (viewData: PrTabViewData) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => {
      root?.render(
        withTestI18n(
          createElement(PrTabView, {
            repoFullName: 'loro-dev/lody',
            prNumber: 42,
            state: 'ready',
            data: viewData,
          }),
          testI18n
        )
      );
    });
    return container;
  };

  it("files a review's thread under the review with its path, line and code", () => {
    const review: GitHubReview = {
      id: 9,
      nodeId: 'PRR_9',
      body: '',
      state: 'changes_requested',
      user: { login: 'alice', id: 1, avatarUrl: '', htmlUrl: 'https://github.com/alice' },
      authorAssociation: 'MEMBER',
      commitId: 'abc123',
      submittedAt: '2026-05-04T00:11:00.000Z',
      htmlUrl: 'https://github.com/loro-dev/lody/pull/42#pullrequestreview-9',
    };
    const el = render({ ...data, reviews: [review], reviewThreads: [makeThread()] });

    const thread = el.querySelector('[data-diff-comment-thread-id="7"]');
    expect(thread?.closest('article')?.textContent).toContain('requested changes');
    expect(thread?.textContent).toContain('src/load.ts');
    expect(thread?.textContent).toContain(':15');
    const excerpt = thread?.querySelector('[data-thread-excerpt]');
    expect(excerpt?.lastElementChild?.textContent).toBe('   return d;');
    expect(thread?.textContent).toContain('Why double it?');
  });

  it('opens an outdated thread collapsed, to a preview of its first comment', () => {
    const el = render({
      ...data,
      reviewThreads: [makeThread({ id: 8, outdated: true })],
    });
    const thread = el.querySelector('[data-diff-comment-thread-id="8"]');
    const toggle = thread?.querySelector<HTMLButtonElement>('button[aria-expanded]');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(thread?.querySelector('[data-thread-excerpt]')).toBeNull();
    expect(toggle?.textContent).toContain('bob: Why double it?');

    flushSync(() => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(thread?.querySelector('[data-thread-excerpt]')).not.toBeNull();
  });
});

describe('PrTabView load failure', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) flushSync(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
  });

  const render = (props: {
    state: PrTabViewState;
    data?: PrTabViewData | null;
    error?: string;
    isAssociated?: boolean;
    isRefreshing?: boolean;
    onRefresh?: () => void | Promise<unknown>;
    onPostComment?: (body: string) => Promise<void> | void;
    onPreferExternalBrowser?: () => void;
    onOpenGitHostSettings?: () => void;
    onOpenLinkSettings?: () => void;
    onGrantChecksPermission?: () => void;
  }) => {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    flushSync(() => {
      root?.render(
        withTestI18n(
          createElement(PrTabView, {
            repoFullName: 'loro-dev/lody',
            prNumber: 42,
            ...props,
          }),
          testI18n
        )
      );
    });
    return container;
  };

  const panel = () => container?.querySelector<HTMLElement>('[data-pr-unavailable]');
  const retryButton = () =>
    [...(panel()?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Retry'
    );

  it('keeps the PR context and offers GitHub + retry instead of a bare failure', () => {
    const onRefresh = vi.fn();
    const onGrantChecksPermission = vi.fn();
    render({
      state: 'error',
      data: null,
      error: 'GitHub request failed: 404 Not Found',
      onRefresh,
      onPostComment: vi.fn(),
      onGrantChecksPermission,
    });

    expect(panel()?.getAttribute('role')).toBe('status');
    expect(panel()?.textContent).toContain('Failed to load pull request');
    expect(panel()?.textContent).toContain('A pull request was found for this branch');
    expect(panel()?.textContent).toContain('You can still view it on GitHub');

    const link = panel()?.querySelector<HTMLAnchorElement>('a[href]');
    expect(link?.href).toBe('https://github.com/loro-dev/lody/pull/42');
    expect(link?.textContent).toContain('Open on GitHub');

    // The verbatim error stays visible as a quiet detail line — not the
    // headline, not a fold.
    expect(panel()?.textContent).toContain('404 Not Found');

    // A 404 hedges toward the one cause the user can repair: app access.
    expect(panel()?.textContent).toContain('can also mean the Lody GitHub App');
    const reviewLink = [...(panel()?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Review app access'
    );
    flushSync(() => reviewLink?.click());
    expect(onGrantChecksPermission).toHaveBeenCalledTimes(1);

    // No affordance that cannot work: no comment composer under a failed load.
    expect(container?.querySelector('[data-pr-comment-composer]')).toBeNull();
    expect(container?.querySelector('textarea')).toBeNull();

    flushSync(() => retryButton()?.click());
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('keeps a typed comment draft across a failed reload', () => {
    const onPostComment = vi.fn();
    render({ state: 'ready', data, onPostComment });
    const textarea = container?.querySelector('textarea');
    expect(textarea).not.toBeNull();

    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        textarea,
        'still reviewing this'
      );
      textarea?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(textarea?.value).toBe('still reviewing this');

    // The reload fails: the composer leaves, the draft does not.
    render({ state: 'error', data: null, error: 'offline', onPostComment });
    expect(container?.querySelector('textarea')).toBeNull();

    render({ state: 'ready', data, onPostComment });
    expect(container?.querySelector('textarea')?.value).toBe('still reviewing this');
  });

  it('uses unassociated copy for clicked external PR links and offers recovery actions for GitHub settings, gh auth login, and link settings', () => {
    const onPreferExternalBrowser = vi.fn();
    const onOpenGitHostSettings = vi.fn();
    const onOpenLinkSettings = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = globalThis.navigator.clipboard;
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    try {
      render({
        state: 'error',
        data: null,
        isAssociated: false,
        error: 'Repository "recall-org/Recall" is not linked to your workspace.',
        onPreferExternalBrowser,
        onOpenGitHostSettings,
        onOpenLinkSettings,
      });

      expect(panel()?.textContent).not.toContain('A pull request was found for this branch');
      expect(panel()?.textContent).toContain(
        'Lody can’t show this pull request’s details right now'
      );

      const guide = container?.querySelector<HTMLElement>('[data-pr-recovery-guide]');
      expect(guide).not.toBeNull();
      expect(guide?.textContent).toContain('Ways to avoid this error');
      expect(guide?.textContent).toContain('gh auth login');

      const githubSettingsBtn = [...(guide?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent?.includes('GitHub settings')
      );
      expect(githubSettingsBtn).not.toBeUndefined();
      flushSync(() => githubSettingsBtn?.click());
      expect(onOpenGitHostSettings).toHaveBeenCalledTimes(1);

      const copyGhBtn = guide?.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy gh auth login"]'
      );
      expect(copyGhBtn).not.toBeNull();
      flushSync(() => copyGhBtn?.click());
      expect(writeText).toHaveBeenCalledWith('gh auth login');

      const alwaysBrowserBtn = [...(panel()?.querySelectorAll('button') ?? [])].find(
        (button) => button.textContent === 'Always open in browser'
      );
      expect(alwaysBrowserBtn).not.toBeUndefined();
      flushSync(() => alwaysBrowserBtn?.click());
      expect(onPreferExternalBrowser).toHaveBeenCalledTimes(1);

      const linkSettingsBtn = [...(guide?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent?.includes('Link settings')
      );
      expect(linkSettingsBtn).not.toBeUndefined();
      flushSync(() => linkSettingsBtn?.click());
      expect(onOpenLinkSettings).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        value: originalClipboard,
        configurable: true,
      });
    }
  });
});

function enterText(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  flushSync(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('PrTabView changes', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) flushSync(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
  });

  const render = (
    props: Omit<PrTabViewProps, 'repoFullName' | 'prNumber'> & { prNumber?: number }
  ) => {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    flushSync(() => {
      root?.render(
        withTestI18n(
          createElement(PrTabView, {
            repoFullName: 'loro-dev/lody',
            prNumber: 42,
            ...props,
          }),
          testI18n
        )
      );
    });
    return container;
  };

  const file = (path: string): GitHubPullRequestFile => ({
    path,
    status: 'modified',
    additions: 1,
    deletions: 0,
    changes: 1,
    sha: 'a'.repeat(40),
    previousPath: null,
    blobUrl: null,
    patch: null,
  });

  const changes: NonNullable<PrTabViewData['changes']> = {
    state: 'ready',
    selection: { type: 'all' },
    commits: [],
    files: [file('src/a.ts'), file('b.ts')],
    contentByPath: new Map(),
    mergeBaseSha: null,
    range: null,
    error: null,
    onSelectionChange: () => {},
    refresh: async () => {},
    loadFile: async () => {},
  };

  const showChanges = (props: Partial<typeof changes>) =>
    render({
      state: 'ready',
      initialTab: 'changes',
      data: { ...data, changes: { ...changes, ...props } },
    });

  it('expands only visible diffs and restores the filter input and hidden rows after clearing', () => {
    const loaded: string[] = [];
    const host = showChanges({
      loadFile: async (item) => {
        loaded.push(item.path);
      },
    });
    const filter = host.querySelector<HTMLInputElement>('input[aria-label="Filter files"]')!;
    const button = (text: string) =>
      [...host.querySelectorAll('button')].find((el) => el.textContent === text);
    expect(host.textContent).toContain('2 files');
    enterText(filter, ' SRC ');
    expect(host.textContent).toContain('1 of 2 files');
    flushSync(() => button('Expand all')!.click());
    expect(loaded).toEqual(['src/a.ts']);
    expect(host.querySelector('section [role="status"]')?.textContent).toContain('Loading file');
    enterText(filter, '');
    flushSync(() => button('Expand all')!.click());
    enterText(filter, 'b.ts');
    flushSync(() => button('Collapse all')!.click());
    enterText(filter, '  Missing  ');
    expect(host.textContent).toContain('No files match “Missing”.');
    expect(button('Expand all')).toBeUndefined();
    expect(button('Collapse all')).toBeUndefined();
    flushSync(() => button('Clear filter')!.click());
    expect(document.activeElement).toBe(filter);
    expect(filter.value).toBe('');
    expect(
      [...host.querySelectorAll('section button')].map((el) => el.getAttribute('aria-expanded'))
    ).toEqual(['true', 'false']);
  });

  it('limits concurrent diff reads, refills open rows and drops expansion on a different PR', () => {
    const files = Array.from({ length: 6 }, (_, index) => file(`file-${index}`));
    const loaded: string[] = [];
    const loadFile = async (item: GitHubPullRequestFile) => {
      loaded.push(item.path);
    };
    const host = showChanges({ files, loadFile });
    const expand = [...host.querySelectorAll('button')].find(
      (el) => el.textContent === 'Expand all'
    )!;
    flushSync(() => expand.click());
    expect(loaded).toEqual(['file-0', 'file-1', 'file-2', 'file-3']);
    showChanges({
      files,
      loadFile,
      contentByPath: new Map([
        ['file-0', { status: 'unavailable', reason: 'binary' }],
        ['file-1', { status: 'loading' }],
        ['file-2', { status: 'loading' }],
        ['file-3', { status: 'loading' }],
      ]),
    });
    expect(host.textContent).toContain('Binary files cannot be rendered as text.');
    expect(loaded.at(-1)).toBe('file-4');
    // Switching commit selection clears expansion immediately without queuing remaining old rows.
    showChanges({
      files,
      selection: { type: 'commit', sha: '1'.repeat(40) },
      loadFile: async (item) => {
        loaded.push(`stale:${item.path}`);
      },
    });
    expect(host.querySelector('section button[aria-expanded="true"]')).toBeNull();
    expect(loaded).toEqual(['file-0', 'file-1', 'file-2', 'file-3', 'file-4']);
    // Re-expand and verify switching PR also resets expansion via key={statsScopeKey}.
    showChanges({ files, loadFile });
    const expandAgain = [...host.querySelectorAll('button')].find(
      (el) => el.textContent === 'Expand all'
    )!;
    flushSync(() => expandAgain.click());
    expect(host.querySelector('section button[aria-expanded="true"]')).not.toBeNull();
    render({
      state: 'ready',
      prNumber: 43,
      initialTab: 'changes',
      data: {
        ...data,
        pullRequest: { ...pullRequest, number: 43 },
        changes: { ...changes, files, loadFile },
      },
    });
    expect(host.querySelector('section button[aria-expanded="true"]')).toBeNull();
    expect(loaded).toEqual([
      'file-0',
      'file-1',
      'file-2',
      'file-3',
      'file-4',
      'file-0',
      'file-1',
      'file-2',
      'file-3',
    ]);
  });

  it('names both range endpoints and distinguishes an empty comparison from loading and errors', () => {
    const commits = ['First', 'Second', 'Third'].map((message, index) => ({
      sha: String(index + 1).repeat(40),
      message,
      authorLogin: null,
      authoredAt: null,
      htmlUrl: null,
      parentSha: null,
    }));
    const host = showChanges({
      files: [],
      commits,
      selection: { type: 'range', startSha: commits[1]!.sha, endSha: commits[2]!.sha },
    });
    expect(host.querySelector('[aria-label="Range start"]')?.textContent).toContain(
      'Second (2222222)'
    );
    expect(host.querySelector('[aria-label="Range end"]')?.textContent).toContain(
      'Third (3333333)'
    );
    expect(host.textContent).toContain('No files changed in this selection.');
    showChanges({ state: 'loading', files: [] });
    expect(host.querySelector('[role="status"] [data-slot="spinner"]')).not.toBeNull();
    showChanges({ state: 'error', files: [], error: new Error('Offline') });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Offline');
    expect(host.querySelector('[role="alert"] button')?.getAttribute('type')).toBe('button');
  });
});

describe('PrTabView merge card', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) flushSync(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
  });

  const render = (pr: GitHubPullRequestDetails, extra: Record<string, unknown> = {}) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => {
      root?.render(
        withTestI18n(
          createElement(PrTabView, {
            repoFullName: 'loro-dev/lody',
            prNumber: 42,
            state: 'ready',
            data: { ...data, pullRequest: pr },
            onMerge: vi.fn(),
            onSetState: vi.fn(),
            ...extra,
          }),
          testI18n
        )
      );
    });
    const el = container;
    return {
      card: el.querySelector<HTMLElement>('[data-pr-merge-card]'),
      header: el.querySelector<HTMLElement>('header'),
    };
  };

  it('drops the header action once merged with no branch left to delete', () => {
    const merged = render({ ...pullRequest, state: 'closed', merged: true });
    expect(
      merged.header?.querySelector('[role="group"], button[aria-label="More actions"]')
    ).toBeNull();
    expect(merged.card?.getAttribute('data-pr-merge-card')).toBe('merged');
  });

  it('names failed checks as the verdict and keeps merging as neutral context', () => {
    const run = (id: number, name: string, conclusion: 'success' | 'failure') => ({
      id,
      name,
      status: 'completed' as const,
      conclusion,
      htmlUrl: null,
      startedAt: null,
      completedAt: null,
      appName: null,
    });
    const failing: GitHubCheckRunsSummary = {
      status: 'completed',
      conclusion: 'failure',
      total: 4,
      runs: [
        run(1, 'build', 'success'),
        run(2, 'lint', 'failure'),
        run(3, 'typecheck', 'failure'),
        run(4, 'test', 'success'),
      ],
    };
    const { card, header } = render(pullRequest, { data: { ...data, checkRuns: failing } });
    expect(card?.getAttribute('data-pr-merge-card')).toBe('ready');
    expect(card?.textContent).toContain('2 checks failed');
    expect(card?.textContent).toContain('Can still merge · 4 checks');
    expect(card?.textContent).not.toContain('Ready to merge');
    const merge = header?.querySelector<HTMLButtonElement>('[data-pr-merge-action] button');
    expect(merge?.disabled).toBe(false);
  });

  it('offers Resolve conflicts as an enabled command while the session can run it', () => {
    const onResolveConflicts = vi.fn();
    const { card, header } = render(
      { ...pullRequest, mergeable: false, mergeableState: 'dirty' },
      { onResolveConflicts }
    );
    expect(card?.getAttribute('data-pr-merge-card')).toBe('conflict');
    expect(card?.textContent).toContain('Conflicts with the base branch');
    const resolve = [...(header?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Resolve conflicts'
    );
    expect(resolve?.disabled).toBe(false);
    flushSync(() => resolve?.click());
    expect(onResolveConflicts).toHaveBeenCalled();
  });

  it('shows the disabled merge for a conflict nobody here can resolve', () => {
    const { card, header } = render({ ...pullRequest, mergeable: false, mergeableState: 'dirty' });
    expect(card?.textContent).toContain('Conflicts with the base branch');
    expect(header?.textContent).not.toContain('Resolve conflicts');
    const merge = [...(header?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Merge'
    );
    expect(merge?.disabled).toBe(true);
  });

  it('renders Queued state pill and badge when the PR is in the merge queue', () => {
    const passing = (id: number, name: string): GitHubCheckRunsSummary => ({
      status: 'completed',
      conclusion: 'success',
      total: 1,
      runs: [
        {
          id,
          name,
          status: 'completed',
          conclusion: 'success',
          htmlUrl: null,
          startedAt: null,
          completedAt: null,
          appName: null,
        },
      ],
    });
    const queuedPr: GitHubPullRequestDetails = {
      ...pullRequest,
      mergeQueue: {
        enabled: true,
        inQueue: true,
        mergeMethod: 'squash',
        entry: { id: 'mq-1', position: 2, state: 'AWAITING_CHECKS' },
      },
    };
    const { card } = render(queuedPr, {
      data: { ...data, pullRequest: queuedPr, checkRuns: passing(1, 'pr-unit') },
    });
    const statePill = container?.querySelector<HTMLElement>('[data-pr-state="queued"]');
    expect(statePill?.textContent).toBe('Queued');
    expect(statePill?.querySelector('.lucide-git-merge-queue')).not.toBeNull();
    expect(card?.getAttribute('data-pr-merge-card')).toBe('queued');
    expect(card?.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe(
      'true'
    );

    flushSync(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;

    render(queuedPr, { embedded: true });
    expect(container?.querySelector('.lucide-git-merge-queue')).not.toBeNull();

    flushSync(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;

    const ejectedBlockedPr: GitHubPullRequestDetails = {
      ...pullRequest,
      mergeableState: 'blocked',
      mergeQueue: {
        enabled: true,
        inQueue: false,
        mergeMethod: 'squash',
        entry: null,
        recentFailure: { commitSha: 'mq-sha', reason: 'timeout' },
      },
    };
    const ejected = render(ejectedBlockedPr, {
      data: {
        ...data,
        pullRequest: ejectedBlockedPr,
        checkRuns: passing(1, 'pr-unit'),
        mergeQueueCheckRuns: passing(2, 'merge-group-e2e'),
      },
    });
    const text = ejected.card?.textContent ?? '';
    expect(text).toMatch(/Merge queue checks.*merge-group-e2e.*Pull request checks/);
    expect(text).toContain('Removed from merge queue · timeout');
    expect(text).not.toContain('All checks passed');
  });

  it('renders a single safe environment URL link in the tab row next to Summary/Changes', () => {
    const { card } = render(pullRequest, {
      provider: 'gitlab',
      data: {
        ...data,
        environments: [
          {
            id: 11,
            name: 'review/feat-preview',
            url: 'https://feat-preview.example.com',
            status: 'success',
          },
          {
            id: 12,
            name: 'review/unsafe',
            url: 'javascript:alert(1)',
            status: 'success',
          },
        ],
      },
    });
    const tabRow = container?.querySelector<HTMLElement>('[data-pr-tab-row]');
    expect(tabRow).not.toBeNull();
    const envLink = tabRow?.querySelector<HTMLAnchorElement>('[data-pr-environment-link]');
    expect(envLink).not.toBeNull();
    expect(envLink?.href).toBe('https://feat-preview.example.com/');
    expect(envLink?.target).toBe('_blank');
    expect(envLink?.title).toBe('review/feat-preview — https://feat-preview.example.com');
    expect(card?.querySelector('[data-pr-environment-link]')).toBeNull();
  });

  it('renders an environments menu trigger in the tab row when multiple safe environments are present', () => {
    const { card } = render(pullRequest, {
      provider: 'gitlab',
      data: {
        ...data,
        environments: [
          { id: 1, name: 'review/web', url: 'https://web.preview.example.com', status: 'success' },
          {
            id: 2,
            name: 'review/docs',
            url: 'https://docs.preview.example.com',
            status: 'success',
          },
        ],
      },
    });
    const tabRow = container?.querySelector<HTMLElement>('[data-pr-tab-row]');
    expect(tabRow?.querySelector('[data-pr-environment-link]')).toBeNull();
    const menuTrigger = tabRow?.querySelector<HTMLButtonElement>('[data-pr-environment-menu]');
    expect(menuTrigger).not.toBeNull();
    expect(menuTrigger?.textContent).toContain('Environments (2)');
    expect(card?.querySelector('[data-pr-environment-menu]')).toBeNull();
  });
});

describe('PrMergeButton', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) flushSync(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
  });

  const renderMergeButton = (props: Parameters<typeof PrMergeButton>[0]) => {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    flushSync(() => {
      root?.render(withTestI18n(createElement(PrMergeButton, props), testI18n));
    });
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button')];
    return { main: buttons[0], trigger: buttons[1] };
  };

  it('uses primary for enabled ready split buttons and unifies disabled ready buttons to secondary', () => {
    const onMerge = vi.fn();
    const onSelectMethod = vi.fn();

    const enabled = renderMergeButton({
      method: 'squash',
      tone: 'ready',
      onMerge,
      onSelectMethod,
    });
    expect(enabled.main?.getAttribute('data-variant')).toBe('primary');
    expect(enabled.trigger?.getAttribute('data-variant')).toBe('primary');
    expect(enabled.main?.disabled).toBe(false);
    expect(enabled.trigger?.disabled).toBe(false);
    flushSync(() => enabled.main?.click());
    expect(onMerge).toHaveBeenCalledWith('squash');

    const disabledReady = renderMergeButton({
      method: 'squash',
      tone: 'ready',
      disabled: true,
      onMerge,
      onSelectMethod,
    });
    expect(disabledReady.main?.getAttribute('data-variant')).toBe('secondary');
    expect(disabledReady.trigger?.getAttribute('data-variant')).toBe('secondary');
    expect(disabledReady.main?.disabled).toBe(true);
    expect(disabledReady.trigger?.disabled).toBe(false);
  });

  it('keeps both segments primary while merging and unifies to secondary when onMerge is omitted', () => {
    const onSelectMethod = vi.fn();

    const merging = renderMergeButton({
      method: 'squash',
      tone: 'ready',
      isMerging: true,
      onMerge: vi.fn(),
      onSelectMethod,
    });
    expect(merging.main?.getAttribute('data-variant')).toBe('primary');
    expect(merging.trigger?.getAttribute('data-variant')).toBe('primary');
    expect(merging.main?.disabled).toBe(true);
    expect(merging.trigger?.disabled).toBe(true);
    expect(merging.main?.textContent).toContain('Merging…');

    const noHandler = renderMergeButton({
      method: 'squash',
      tone: 'ready',
      onSelectMethod,
    });
    expect(noHandler.main?.getAttribute('data-variant')).toBe('secondary');
    expect(noHandler.trigger?.getAttribute('data-variant')).toBe('secondary');
    expect(noHandler.main?.disabled).toBe(true);
    expect(noHandler.trigger?.disabled).toBe(false);
  });
});
