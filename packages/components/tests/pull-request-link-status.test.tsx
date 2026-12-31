// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClientProvider } from '@tanstack/react-query';
import type { SessionMeta } from '@lody/shared';

const hosted = vi.hoisted(() => ({ repos: [] as { id: number; fullName: string }[] }));
const sessions = vi.hoisted(() => ({ active: [] as unknown[], archived: [] as unknown[] }));

vi.mock('../src/hooks/use-github-workspace', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useGithubWorkspaceStatus: () => 'allowed',
  useGithubWorkspaceQuery: () => hosted.repos,
}));
vi.mock('../src/hooks/use-visible-session-metas', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useVisibleSessionMetas: () => ({ allActiveSessions: sessions.active }),
  useVisibleArchivedSessionMetas: () => ({ archivedSessions: sessions.archived }),
  useVisibleMachineIdSet: () => ({ ownedMachineIds: new Set() }),
}));
vi.mock('../src/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({ machines: new Map() }),
}));
vi.mock('../src/hooks/use-visible-local-projects', () => ({
  useVisibleLocalProjects: () => ({ projects: new Map() }),
}));

import { MarkdownRenderer } from '../src/components/ai-gui/markdown-renderer';
import { PullRequestLinkStatusHost } from '../src/hooks/use-pull-request-link-status';
import { installGitHubTokenPort } from '../src/lib/github-token-port';
import { invalidateGitHubTokensForWorkspace } from '../src/lib/github-token';
import {
  PULL_REQUEST_LINK_SETTLE_MS,
  PullRequestLinkStatusStore,
} from '../src/lib/pull-request-link-status';
import { createTestQueryClient } from '../src/lib/query-client';
import { createTestI18n, withTestI18n } from './test-i18n';
import { TestOrdinaryWorkspaceProvider } from './test-platform';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE = 'workspace-1';
const testI18n = createTestI18n();
const url = (number: number, repo = 'acme/app') => `https://github.com/${repo}/pull/${number}`;

type Answer = { state: string; isDraft?: boolean; isInMergeQueue?: boolean };

describe('pull request link status', () => {
  let container: HTMLDivElement;
  let root: Root;
  let uninstallTokens: () => void;
  let queryClient: ReturnType<typeof createTestQueryClient>;
  let answers: Record<number, Answer>;
  let graphQlStatus: number;
  /** PR numbers of each GitHub status request, in order. */
  let reads: number[][];

  beforeEach(() => {
    vi.useFakeTimers();
    hosted.repos = [{ id: 7, fullName: 'acme/app' }];
    sessions.active = [];
    sessions.archived = [];
    answers = {};
    graphQlStatus = 200;
    reads = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = String(input);
      if (target === 'https://api.github.com/repos/acme/app') {
        return new Response(JSON.stringify({ id: 7, full_name: 'acme/app' }));
      }
      if (target !== 'https://api.github.com/graphql') throw new Error(`Unexpected ${target}`);
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      const numbers = [...query.matchAll(/pullRequest\(number: (\d+)\)/g)].map((m) => Number(m[1]));
      reads.push(numbers);
      if (graphQlStatus !== 200) return new Response('denied', { status: graphQlStatus });
      const nodes = numbers.map((number) => [
        `pr${number}`,
        answers[number]
          ? {
              number,
              title: `PR ${number}`,
              updatedAt: '2026-12-23T11:30:00Z',
              ...answers[number],
            }
          : null,
      ]);
      return new Response(
        JSON.stringify({
          data: { repository: { nameWithOwner: 'acme/app', ...Object.fromEntries(nodes) } },
        })
      );
    });
    uninstallTokens = installGitHubTokenPort({
      getRepoToken: async () => ({
        success: true,
        token: 'token',
        expiresAt: '2099-01-01T00:00:00Z',
      }),
      getOperationToken: async () => {
        throw new Error('Chips never ask for an operation token');
      },
    });
    queryClient = createTestQueryClient();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    // The app-wide store drops retired chips on its next tick.
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_LINK_SETTLE_MS * 3);
    invalidateGitHubTokensForWorkspace(WORKSPACE);
    queryClient.clear();
    container.remove();
    uninstallTokens();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const render = async (markdown: string | null, options: { host?: boolean } = {}) => {
    const wrap = (children: ReactNode) => (
      <TestOrdinaryWorkspaceProvider workspaceId={WORKSPACE}>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </TestOrdinaryWorkspaceProvider>
    );
    await act(async () => {
      root.render(
        withTestI18n(
          wrap(
            <>
              {options.host === false ? null : (
                <PullRequestLinkStatusHost workspaceId={WORKSPACE} />
              )}
              {markdown === null ? null : <MarkdownRenderer text={markdown} />}
            </>
          ),
          testI18n
        )
      );
    });
  };
  const settle = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PULL_REQUEST_LINK_SETTLE_MS * 3);
    });
  };
  const anchor = (number: number) =>
    container.querySelector<HTMLAnchorElement>(`a[href="${url(number)}"]`)!;
  const status = (number: number) =>
    anchor(number).querySelector('[data-github-reference]')?.getAttribute('data-pr-status') ?? null;
  const session = (number: number, state: string, isArchived = false) =>
    ({
      id: `session-${number}`,
      isArchived,
      pullRequests: [{ url: url(number), status: state }],
    }) as unknown as SessionMeta;

  it('shows each status from one request, however often a pull request is linked', async () => {
    answers = {
      1: { state: 'OPEN' },
      2: { state: 'OPEN', isDraft: true },
      3: { state: 'MERGED' },
      4: { state: 'CLOSED' },
      5: { state: 'OPEN', isInMergeQueue: true },
    };
    await render([1, 2, 3, 4, 5, 1, 3].map((n) => `- ${url(n)}`).join('\n'));
    expect(status(1)).toBeNull();
    await settle();

    expect([1, 2, 3, 4, 5].map(status)).toEqual(['open', 'draft', 'merged', 'closed', 'queued']);
    expect(anchor(3).getAttribute('aria-label')).toBe('PR acme/app#3 · Merged');
    expect(anchor(3).querySelector('svg')?.classList).toContain('lucide-git-merge');
    expect(anchor(3).textContent).toBe('acme/app#3');
    expect(reads).toEqual([[1, 2, 3, 4, 5]]);
  });

  it('asks only about new pull requests when more links appear', async () => {
    answers = { 1: { state: 'OPEN' }, 2: { state: 'MERGED' } };
    await render(url(1));
    await settle();
    await render(`${url(1)}\n\n${url(2)}`);
    await settle();
    expect([status(1), status(2)]).toEqual(['open', 'merged']);
    expect(reads).toEqual([[1], [2]]);
  });

  it('keeps the plain clickable chip when GitHub refuses, without repeating the read', async () => {
    graphQlStatus = 403;
    await render(url(1));
    await settle();
    await render(null);
    await settle();
    await render(url(1));
    await settle();

    expect(status(1)).toBeNull();
    expect(anchor(1).getAttribute('aria-label')).toBe('PR acme/app#1');
    expect(anchor(1).querySelector('svg')?.classList).toContain('lucide-git-pull-request');
    expect(reads).toEqual([[1]]);
  });

  it('takes the status a conversation already tracks without asking GitHub', async () => {
    sessions.active = [session(1, 'draft')];
    sessions.archived = [session(2, 'merged', true), session(3, 'open', true)];
    answers = { 3: { state: 'CLOSED' } };
    await render([1, 2, 3].map((n) => url(n)).join('\n\n'));
    await settle();

    // An archived conversation is no longer polled, so its open status is re-read.
    expect([1, 2, 3].map(status)).toEqual(['draft', 'merged', 'closed']);
    expect(reads).toEqual([[3]]);
  });

  it('stays a plain chip where nothing resolves statuses, and leaves issues alone', async () => {
    await render(`${url(1)}\n\nhttps://github.com/acme/app/issues/9`, { host: false });
    await settle();
    expect(status(1)).toBeNull();
    expect(container.querySelector('[data-github-reference="issue"]')).not.toBeNull();
    expect(reads).toEqual([]);
  });

  it('never requests links that vanish before settling, like a URL still being typed', () => {
    const store = new PullRequestLinkStatusStore();
    const retire = store.request('partial');
    vi.advanceTimersByTime(PULL_REQUEST_LINK_SETTLE_MS - 1);
    retire();
    store.request('complete');
    vi.advanceTimersByTime(PULL_REQUEST_LINK_SETTLE_MS * 3);
    expect(store.getRequested()).toEqual(['complete']);
  });
});
