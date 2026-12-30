// @vitest-environment jsdom
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GitHostMrDetailsPayload,
  MachineGitHostControlOperation,
  MachineGitHostControlResult,
  MachineId,
  WorkspaceId,
} from '@lody/shared';

import { currentWorkspaceIdAtom } from '../src/atoms';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import {
  sessionPrMergeStatusesAtom,
  setSessionPrMerging,
} from '../src/atoms/session-pr-merge-status';
import {
  clearGitLabMrDetailsCacheForTest,
  useGitLabMrDetails,
  type UseGitLabMrDetailsResult,
} from '../src/hooks/use-gitlab-mr-details';
import {
  clearGitLabMachineReposCacheForTest,
  invalidateGitLabMachineCache,
  useGitLabRepoBranches,
  useSelectedGitLabProjects,
} from '../src/hooks/use-gitlab-machine-repos';
import {
  GitLabIntegrationPanel,
  useMachineGitHosts,
} from '../src/components/settings/machine-git-hosts';
import { useGitLabMrDiff } from '../src/hooks/use-gitlab-mr-diff';
import type { UseGitHubPrDiffResult } from '../src/hooks/use-github-pr-diff';
import type { CloudMachineSummary } from '@lody/cloud-api';
import type { CloudApi, PlatformProvider } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { getLodyMachinePresenceKey, getServerNow, type LodyPresenceInstanceId } from '@lody/shared';
import { setWorkspaceCloudMachinesAtom } from '../src/atoms/cloud-machines';
import { setLodyPresenceStatesAtom } from '../src/atoms/presence';
import { toast } from '../src/lib/toast';
import { TEST_CLOUD_PLATFORM } from './test-platform';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../src/hooks/use-machine-online-status', () => ({
  useMachineOnlineStatus: () => 'online',
  useOnlineMachineIds: () => new Set(['m-1']),
}));
vi.mock('../src/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({
    machines: new Map([
      ['m-1', { id: 'm-1', name: 'Laptop', protocolCapabilities: { gitHostControl: 2 } }],
    ]),
  }),
}));

const activeMounts: Array<{ root: Root; container: HTMLDivElement }> = [];

/** The cloud wake action; a test replaces it to observe or refuse a wake. */
let wakeCloudMachine: (args: unknown) => Promise<unknown> = async () => ({ status: 'awake' });
const GIT_HOST_TEST_PLATFORM: PlatformProvider = {
  ...TEST_CLOUD_PLATFORM,
  cloudApi: {
    ...TEST_CLOUD_PLATFORM.cloudApi!,
    useAction: (() => (args: unknown) => wakeCloudMachine(args)) as CloudApi['useAction'],
  },
};
function GitHostTestPlatform({ children }: { children?: ReactNode }) {
  return (
    <PlatformContext.Provider value={GIT_HOST_TEST_PLATFORM}>{children}</PlatformContext.Provider>
  );
}

afterEach(() => {
  while (activeMounts.length > 0) {
    const mount = activeMounts.pop()!;
    act(() => mount.root.unmount());
    mount.container.remove();
  }
  clearGitLabMrDetailsCacheForTest();
  clearGitLabMachineReposCacheForTest();
  wakeCloudMachine = async () => ({ status: 'awake' });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMrDetails(overrides?: Partial<GitHostMrDetailsPayload>): GitHostMrDetailsPayload {
  return {
    pullRequest: {
      number: 12,
      nodeId: '1200',
      title: 'Fix MR hook stability',
      body: '',
      state: 'open',
      merged: false,
      draft: false,
      htmlUrl: 'https://git.corp.internal/org/app/-/merge_requests/12',
      baseRef: 'main',
      baseSha: 'base123',
      headRef: 'feat/mr',
      headSha: 'head123',
      user: { login: 'alice', id: 1, avatarUrl: '', htmlUrl: '' },
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      mergedAt: null,
      closedAt: null,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      commits: 1,
      mergeable: true,
      mergeableState: 'clean',
    },
    reviewThreads: [],
    reviews: [],
    issueComments: [],
    checkRuns: { status: 'completed', conclusion: 'success', total: 0, runs: [] },
    approvedByViewer: false,
    approvalsCount: 0,
    mergeMethods: ['merge', 'squash', 'rebase'],
    ...overrides,
  };
}

function makeStore(
  workspaceId: WorkspaceId,
  handler: (
    machineId: MachineId,
    op: MachineGitHostControlOperation
  ) => Promise<MachineGitHostControlResult>
) {
  const store = createStore();
  store.set(runtimeAtom, {
    workspaceId,
    requestMachineGitHostControl: handler,
  } as unknown as WorkspaceRuntime);
  store.set(currentWorkspaceIdAtom, workspaceId);
  return store;
}

async function mountHook<P, R>(
  store: ReturnType<typeof createStore>,
  useHook: (props: P) => R,
  initialProps: P
) {
  let latest!: R;
  function Harness({ props }: { props: P }) {
    latest = useHook(props);
    return null;
  }
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  activeMounts.push({ root, container });
  const render = async (props: P) => {
    await act(async () => {
      root.render(
        createElement(
          GitHostTestPlatform,
          null,
          createElement(Provider, { store }, createElement(Harness, { props }))
        )
      );
    });
  };
  await render(initialProps);
  return {
    get current() {
      return latest;
    },
    rerender: render,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe('GitLab MR review hooks behavioral contracts', () => {
  it('useGitLabMrDiff loads once, skips unavailable file retries, and preserves loaded diff across visible toggles', async () => {
    let changesCalls = 0;
    let fileCalls = 0;
    const changesDeferred = createDeferred<MachineGitHostControlResult>();
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'mr-get-changes') {
        changesCalls += 1;
        return await changesDeferred.promise;
      }
      if (op.action === 'mr-get-file-content') {
        fileCalls += 1;
        return {
          type: 'machine/git-host-control',
          ok: true,
          mrFileContent: { status: 'unavailable', reason: 'binary' },
        };
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    });

    const baseProps = {
      machineId: 'm-1' as MachineId,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/app',
      mrNumber: 12,
      baseRef: 'main',
      baseSha: 'base123',
      headSha: 'head123',
      selection: { type: 'all' as const },
      visible: true,
    };
    const hook = await mountHook<typeof baseProps, UseGitHubPrDiffResult>(
      store,
      useGitLabMrDiff,
      baseProps
    );

    await act(async () => {
      changesDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        mrChanges: {
          commits: [],
          files: [
            {
              path: 'image.png',
              previousPath: null,
              status: 'added',
              additions: 0,
              deletions: 0,
              changes: 0,
              sha: null,
              blobUrl: null,
              rawUrl: null,
              patch: null,
            },
          ],
          mergeBaseSha: 'base123',
          headSha: 'head123',
        },
      });
      await changesDeferred.promise;
    });

    expect(changesCalls).toBe(1);
    expect(hook.current.state).toBe('ready');

    const file = hook.current.files[0]!;
    await act(async () => {
      await hook.current.loadFile(file);
      await hook.current.loadFile(file);
    });
    expect(fileCalls).toBe(1);
    expect(hook.current.contentByPath.get('image.png')).toEqual({
      status: 'unavailable',
      reason: 'binary',
    });

    // Toggling visibility false -> true for the same requestKey preserves files and file contents.
    await hook.rerender({ ...baseProps, visible: false });
    await hook.rerender({ ...baseProps, visible: true });
    expect(changesCalls).toBe(1);
    expect(hook.current.state).toBe('ready');
    expect(hook.current.files).toHaveLength(1);
    expect(hook.current.contentByPath.get('image.png')).toEqual({
      status: 'unavailable',
      reason: 'binary',
    });
  });

  it('useGitLabMrDetails handles rebase non-merge, syncs external merge state, and clears in-view merge errors', async () => {
    let failMerge = false;
    const store = makeStore('ws-a' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'mr-get-details') {
        return {
          type: 'machine/git-host-control',
          ok: true,
          mrDetails: makeMrDetails({
            environments: [
              {
                id: 11,
                name: 'review/feat-mr',
                url: 'https://feat-mr.preview.example.com',
                status: 'success',
              },
            ],
          }),
        };
      }
      if (op.action === 'mr-action' && op.mrAction.kind === 'merge') {
        if (failMerge) {
          return { type: 'machine/git-host-control', ok: false, error: 'Pipeline failed' };
        }
        return {
          type: 'machine/git-host-control',
          ok: true,
          mrAction: { ok: true, merged: false, message: 'Rebase scheduled.' },
        };
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    });

    const props = {
      sessionId: 'sess-1',
      machineId: 'm-1' as MachineId,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/app',
      mrNumber: 12,
      visible: false,
    };
    const hook = await mountHook<typeof props, UseGitLabMrDetailsResult>(
      store,
      useGitLabMrDetails,
      props
    );

    expect(hook.current.state).toBe('ready');
    expect(hook.current.data?.environments).toEqual([
      {
        id: 11,
        name: 'review/feat-mr',
        url: 'https://feat-mr.preview.example.com',
        status: 'success',
      },
    ]);

    let rebaseResult = true;
    await act(async () => {
      rebaseResult = (await hook.current.mergePullRequest('rebase')) as boolean;
    });
    expect(rebaseResult).toBe(false);
    expect(store.get(sessionPrMergeStatusesAtom)['sess-1']).toBeUndefined();

    // External merge status (e.g. from Info Bar) reflects in isMerging.
    await act(async () => {
      setSessionPrMerging(store, 'sess-1', { prNumber: 12, repoFullName: 'org/app' });
    });
    expect(hook.current.isMerging).toBe(true);

    // In-view merge error clears 'merging' rather than writing a sticky 'failed' banner.
    failMerge = true;
    await act(async () => {
      await expect(hook.current.mergePullRequest('merge')).rejects.toThrow('Pipeline failed');
    });
    expect(store.get(sessionPrMergeStatusesAtom)['sess-1']).toBeUndefined();
  });

  it('useGitLabMrDetails prevents stale/joined refreshes from clobbering optimistic deleteBranch and isolates workspaces', async () => {
    const initialDeferred = createDeferred<MachineGitHostControlResult>();
    const slowDeferred = createDeferred<MachineGitHostControlResult>();
    let fetchCount = 0;

    const handler = async (
      _machineId: MachineId,
      op: MachineGitHostControlOperation
    ): Promise<MachineGitHostControlResult> => {
      if (op.action === 'mr-get-details') {
        fetchCount += 1;
        if (fetchCount === 1) return await initialDeferred.promise;
        if (fetchCount === 2) return await slowDeferred.promise;
        return {
          type: 'machine/git-host-control',
          ok: true,
          mrDetails: makeMrDetails({
            pullRequest: { ...makeMrDetails().pullRequest, title: 'Fresh Title' },
            branchExists: false,
          }),
        };
      }
      if (op.action === 'mr-action' && op.mrAction.kind === 'delete-branch') {
        return { type: 'machine/git-host-control', ok: true, mrAction: { ok: true } };
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    };

    const store = makeStore('ws-a' as WorkspaceId, handler);
    const props = {
      sessionId: 'sess-1',
      machineId: 'm-1' as MachineId,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/app',
      mrNumber: 12,
      visible: false,
    };
    const hookA = await mountHook<typeof props, UseGitLabMrDetailsResult>(
      store,
      useGitLabMrDetails,
      props
    );
    const hookB = await mountHook<typeof props, UseGitLabMrDetailsResult>(
      store,
      useGitLabMrDetails,
      props
    );

    // Both hooks share the first in-flight request; resolve it cleanly.
    await act(async () => {
      initialDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        mrDetails: makeMrDetails({ branchExists: true }),
      });
      await initialDeferred.promise;
    });
    expect(fetchCount).toBe(1);
    expect(hookA.current.branchExists).toBe(true);
    expect(hookB.current.branchExists).toBe(true);

    // Start a slow refresh, then run deleteBranch (optimistic branchExists: false + newer refresh).
    let slowRefreshPromise!: Promise<unknown>;
    act(() => {
      slowRefreshPromise = hookA.current.refresh();
    });
    await act(async () => {
      await hookA.current.deleteBranch();
    });
    expect(hookA.current.branchExists).toBe(false);
    expect(hookB.current.branchExists).toBe(false);
    expect(hookA.current.data?.pullRequest.title).toBe('Fresh Title');

    // Resolving the older slow refresh must NOT clobber the newer title or branchExists: false.
    await act(async () => {
      slowDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        mrDetails: makeMrDetails({
          pullRequest: { ...makeMrDetails().pullRequest, title: 'Stale Title' },
          branchExists: true,
        }),
      });
      await slowRefreshPromise;
    });
    expect(hookA.current.data?.pullRequest.title).toBe('Fresh Title');
    expect(hookA.current.branchExists).toBe(false);

    // Switching workspace must NOT read workspace A's cache entry.
    await act(async () => {
      store.set(currentWorkspaceIdAtom, 'ws-b' as WorkspaceId);
      store.set(runtimeAtom, {
        workspaceId: 'ws-b',
        requestMachineGitHostControl: async () => ({
          type: 'machine/git-host-control',
          ok: true,
          mrDetails: makeMrDetails({
            pullRequest: { ...makeMrDetails().pullRequest, title: 'Workspace B Title' },
          }),
        }),
      } as unknown as WorkspaceRuntime);
    });
    expect(hookA.current.data?.pullRequest.title).toBe('Workspace B Title');
  });
});

describe('GitLab M3 hooks and settings behavioral contracts', () => {
  it('useGitLabRepoBranches keeps defaultBranch null while loading, deduplicates in-flight RPCs, and refetches on cache invalidation', async () => {
    let calls = 0;
    const firstDeferred = createDeferred<MachineGitHostControlResult>();
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'list-branches') {
        calls += 1;
        if (calls === 1) return await firstDeferred.promise;
        return {
          type: 'machine/git-host-control',
          ok: true,
          branches: { defaultBranch: 'develop', branches: ['develop', 'master'] },
        };
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    });

    const props = {
      machineId: 'm-1' as MachineId,
      remoteRepo: {
        provider: 'gitlab' as const,
        baseUrl: 'https://git.corp.internal',
        repoPath: 'org/app',
      },
    };
    const hookA = await mountHook(store, useGitLabRepoBranches, props);
    const hookB = await mountHook(store, useGitLabRepoBranches, props);

    // Must not poison branch state with 'main' while loading.
    expect(hookA.current.defaultBranch).toBeNull();
    expect(calls).toBe(1);

    await act(async () => {
      firstDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        branches: { defaultBranch: 'master', branches: ['master', 'feat/x'] },
      });
      await firstDeferred.promise;
    });
    expect(hookA.current.defaultBranch).toBe('master');
    expect(hookB.current.defaultBranch).toBe('master');

    // Invalidating the machine cache causes mounted pickers to refetch fresh branches.
    await act(async () => {
      invalidateGitLabMachineCache('m-1' as MachineId);
    });
    expect(calls).toBe(2);
    expect(hookA.current.defaultBranch).toBe('develop');
  });

  it('shows each GitLab instance once, with the saved account and discovery details, and drops stale probe results after removal', async () => {
    const builtin = {
      id: 'gitlab.com',
      kind: 'gitlab',
      baseUrl: 'https://gitlab.com',
      authMode: 'auto',
      source: 'builtin',
      hasToken: false,
      status: 'unconfigured',
    } as const;
    const cli = {
      ...builtin,
      id: 'git.example',
      baseUrl: 'https://git.example',
      source: 'cli',
      status: 'connected',
      account: 'dev',
    } as const;
    const manual = {
      ...cli,
      id: 'git.example/team',
      baseUrl: 'https://git.example/team',
      source: 'manual',
      hasToken: true,
      account: 'owner',
    } as const;
    let removed = false;
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'remove') removed = true;
      const hosts = removed ? [builtin, cli] : [builtin, cli, manual];
      if (op.action === 'test')
        return {
          type: 'machine/git-host-control',
          ok: true,
          hosts: [
            builtin,
            { ...cli, status: 'unreachable', account: undefined, lastError: 'Offline' },
            manual,
          ],
        };
      return {
        type: 'machine/git-host-control',
        ok: true,
        hosts,
        discovered: [builtin, cli, manual].map(({ id, baseUrl }) => ({
          id,
          baseUrl,
          kind: 'gitlab',
          sshHosts: [],
          sources: ['local-project'],
          projectNames: ['sample-project'],
          hasCredential: true,
          probeStatus:
            id === builtin.id || (removed && id === manual.id)
              ? 'gitlab-auth-required'
              : 'gitlab-ready',
          alreadyConfigured: id === manual.id && !removed,
        })),
      };
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    activeMounts.push({ root, container });
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: {} } } });
    await act(async () =>
      root.render(
        <GitHostTestPlatform>
          <Provider store={store}>
            <I18nextProvider i18n={i18n}>
              <GitLabIntegrationPanel />
            </I18nextProvider>
          </Provider>
        </GitHostTestPlatform>
      )
    );
    const rows = () => Array.from(container.querySelectorAll<HTMLElement>('[role="group"]'));
    const button = (row: HTMLElement, label: string) =>
      Array.from(row.querySelectorAll('button')).find(
        (b) => b.textContent === label || b.getAttribute('aria-label') === label
      )!;
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual([
      'git.example',
      'git.example/team',
      'gitlab.com',
    ]);
    expect(rows()[0].textContent).toContain('@dev');
    expect(rows()[1].textContent).toContain('@owner');
    expect(rows()[2].textContent).toContain('Auth required');
    expect(rows()[2].querySelector('button')?.getAttribute('aria-label')).toContain('Connect');
    expect(container.textContent).not.toContain('sample-project');
    expect(container.textContent).not.toContain('Test connection');
    const select = (index: number) =>
      rows()[index].querySelector<HTMLButtonElement>('button[aria-pressed]')!;
    expect(select(0).getAttribute('aria-pressed')).toBe('true');
    await act(async () => select(1).click());
    expect(select(1).getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('h3')[1]?.textContent).toContain('git.example/team');
    await act(async () => button(rows()[0], 'Details').click());
    await act(async () => button(document.body, 'Test connection').click());
    expect(rows().find((r) => r.getAttribute('aria-label') === cli.id)?.textContent).toContain(
      'Unreachable'
    );
    const team = rows().find((r) => r.getAttribute('aria-label') === manual.id)!;
    await act(async () => button(team, 'Details').click());
    expect(document.body.textContent).toContain('sample-project');
    await act(async () => button(document.body, 'Remove').click());
    expect(container.textContent).not.toContain('@owner');
    expect(rows().find((r) => r.getAttribute('aria-label') === manual.id)?.textContent).toContain(
      'Auth required'
    );
  });

  it('enables GitLab projects across pages only for the selected machine and workspace', async () => {
    const machineId = 'm-1' as MachineId;
    const host = {
      id: 'git.example',
      kind: 'gitlab',
      baseUrl: 'https://git.example',
      authMode: 'cli',
      source: 'cli',
      hasToken: false,
      status: 'connected',
    } as const;
    const store = makeStore('projects-ws' as WorkspaceId, async (_, op) => {
      if (op.action !== 'list-repos')
        return { type: 'machine/git-host-control', ok: true, hosts: [host] };
      if (op.instanceId !== host.id)
        return { type: 'machine/git-host-control', ok: false, error: 'Wrong instance' };
      const name = op.page === 2 ? 'backend' : 'frontend';
      return {
        type: 'machine/git-host-control',
        ok: true,
        nextPage: op.page === 1 ? 2 : undefined,
        repos: [
          {
            instanceId: host.id,
            remoteRepo: {
              provider: 'gitlab',
              baseUrl: host.baseUrl,
              repoPath: 'group/team/' + name,
            },
            name,
            defaultBranch: 'trunk',
          },
        ],
      };
    });
    const picker = await mountHook(store, useSelectedGitLabProjects, machineId);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    activeMounts.push({ root, container });
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: {} } } });
    await act(async () =>
      root.render(
        <GitHostTestPlatform>
          <Provider store={store}>
            <I18nextProvider i18n={i18n}>
              <GitLabIntegrationPanel />
            </I18nextProvider>
          </Provider>
        </GitHostTestPlatform>
      )
    );
    const click = async (selector: string) =>
      act(async () => container.querySelector<HTMLElement>(selector)!.click());
    const page = async (label: string) =>
      act(async () =>
        Array.from(container.querySelectorAll('button'))
          .find((b) => b.textContent === label)!
          .click()
      );
    expect(picker.current).toEqual([]);
    await page('Next page');
    await click('[role="switch"][aria-label="group/team/backend"]');
    expect(picker.current).toMatchObject([
      {
        instanceId: host.id,
        remoteRepo: { baseUrl: host.baseUrl, repoPath: 'group/team/backend' },
        defaultBranch: 'trunk',
      },
    ]);
    await page('Previous page');
    expect(
      container.querySelector('[aria-label="group/team/backend"]')?.getAttribute('aria-checked')
    ).toBe('true');
    await picker.rerender('m-2' as MachineId);
    expect(picker.current).toEqual([]);
    await picker.rerender(machineId);
    await act(async () => {
      store.set(currentWorkspaceIdAtom, 'another-ws' as WorkspaceId);
    });
    expect(picker.current).toEqual([]);
    await act(async () => {
      store.set(currentWorkspaceIdAtom, 'projects-ws' as WorkspaceId);
    });
    await click('[role="switch"][aria-label="group/team/backend"]');
    expect(picker.current).toEqual([]);
  });

  it('useMachineGitHosts clears loading when discover resolves before list', async () => {
    const listDeferred = createDeferred<MachineGitHostControlResult>();
    const discoverDeferred = createDeferred<MachineGitHostControlResult>();
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'list') return await listDeferred.promise;
      if (op.action === 'discover') return await discoverDeferred.promise;
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    });

    const fakeT = ((_key: string, fallback?: string) => fallback ?? '') as unknown as Parameters<
      typeof useMachineGitHosts
    >[2];
    const hook = await mountHook(
      store,
      (p: { machineId: MachineId; enabled: boolean }) =>
        useMachineGitHosts(p.machineId, p.enabled, fakeT),
      { machineId: 'm-1' as MachineId, enabled: true }
    );

    expect(hook.current.loading).toBe(true);
    expect(hook.current.discovering).toBe(true);

    // Discover finishes first and applies hosts.
    await act(async () => {
      discoverDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        hosts: [
          {
            id: 'gitlab.com',
            kind: 'gitlab',
            baseUrl: 'https://gitlab.com',
            authMode: 'auto',
            source: 'builtin',
            hasToken: false,
            status: 'unconfigured',
          },
        ],
        discovered: [],
      });
      await discoverDeferred.promise;
    });
    expect(hook.current.discovering).toBe(false);
    expect(hook.current.hosts).toHaveLength(1);

    // List finishes later — loading MUST still clear to false.
    await act(async () => {
      listDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        hosts: [],
      });
      await listDeferred.promise;
    });
    expect(hook.current.loading).toBe(false);
    expect(hook.current.hosts).toHaveLength(1);
  });

  it('useMachineGitHosts cancels an in-flight mount discover on host removal instead of resurrecting the removed host', async () => {
    const manualHost = {
      id: 'git.corp.internal',
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal',
      authMode: 'pat',
      source: 'manual',
      hasToken: true,
      status: 'connected',
      account: 'owner',
    } as const;
    const mountDiscoverDeferred = createDeferred<MachineGitHostControlResult>();
    let discoverCalls = 0;
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'list') {
        return { type: 'machine/git-host-control', ok: true, hosts: [manualHost] };
      }
      if (op.action === 'discover') {
        discoverCalls += 1;
        if (discoverCalls === 1) return await mountDiscoverDeferred.promise;
        return {
          type: 'machine/git-host-control',
          ok: true,
          hosts: [],
          discovered: [
            {
              id: manualHost.id,
              baseUrl: manualHost.baseUrl,
              kind: 'gitlab',
              sshHosts: [],
              sources: ['local-project'],
              projectNames: ['app'],
              hasCredential: false,
              probeStatus: 'gitlab-auth-required',
              alreadyConfigured: false,
            },
          ],
        };
      }
      if (op.action === 'remove') {
        return { type: 'machine/git-host-control', ok: true, hosts: [] };
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    });

    const fakeT = ((_key: string, fallback?: string) => fallback ?? '') as unknown as Parameters<
      typeof useMachineGitHosts
    >[2];
    const hook = await mountHook(
      store,
      (p: { machineId: MachineId; enabled: boolean }) =>
        useMachineGitHosts(p.machineId, p.enabled, fakeT),
      { machineId: 'm-1' as MachineId, enabled: true }
    );

    expect(hook.current.hosts).toEqual([manualHost]);
    expect(discoverCalls).toBe(1);

    // Remove the host while mount-time discover #1 is still in flight.
    await act(async () => {
      await hook.current.removeRow(manualHost);
    });
    expect(discoverCalls).toBe(2);
    expect(hook.current.hosts).toEqual([]);

    // Resolving the stale pre-removal discover #1 must NOT resurrect the removed host.
    await act(async () => {
      mountDiscoverDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        hosts: [manualHost],
        discovered: [
          {
            id: manualHost.id,
            baseUrl: manualHost.baseUrl,
            kind: 'gitlab',
            sshHosts: [],
            sources: ['local-project'],
            projectNames: ['app'],
            hasCredential: true,
            probeStatus: 'gitlab-ready',
            alreadyConfigured: true,
          },
        ],
      });
      await mountDiscoverDeferred.promise;
    });

    expect(hook.current.hosts).toEqual([]);
    expect(hook.current.instances).toHaveLength(1);
    expect(hook.current.instances[0]?.candidate?.probeStatus).toBe('gitlab-auth-required');
  });

  it('useMachineGitHosts wakes a sleeping cloud machine before asking it anything', async () => {
    const machineId = 'm-1' as MachineId;
    const reached: string[] = [];
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      reached.push(op.action);
      return { type: 'machine/git-host-control', ok: true, hosts: [], discovered: [] };
    });
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-1',
      machines: [
        {
          id: 'cm-1',
          workspaceId: 'ws-1',
          lodyMachineId: machineId,
          displayName: 'Lody Cloud Machine',
          shape: 'b-16',
          appliedShape: 'b-16',
          lifecycleState: 'ready',
          powerState: 'asleep',
          region: 'sin',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        } as CloudMachineSummary,
      ],
    });
    store.set(setLodyPresenceStatesAtom, {});
    const woken = createDeferred<void>();
    wakeCloudMachine = async (args) => {
      expect(args).toEqual({ workspaceId: 'ws-1', lodyMachineId: machineId });
      woken.resolve();
      return { status: 'waking' };
    };
    const fakeT = ((_key: string, fallback?: string) => fallback ?? '') as unknown as Parameters<
      typeof useMachineGitHosts
    >[2];
    const hook = await mountHook(
      store,
      (p: { machineId: MachineId }) => useMachineGitHosts(p.machineId, true, fakeT),
      { machineId }
    );
    await act(async () => {
      await woken.promise;
    });
    // Woken but not yet serving: nothing may be sent to its expired request stream.
    expect(reached).toEqual([]);
    expect(hook.current.loading).toBe(true);

    await act(async () => {
      store.set(setLodyPresenceStatesAtom, {
        [getLodyMachinePresenceKey(machineId, 'inst-1' as LodyPresenceInstanceId)]: {
          kind: 'machine',
          machineId,
          instanceId: 'inst-1' as LodyPresenceInstanceId,
          updatedAt: getServerNow(),
        },
      });
    });
    await vi.waitFor(() => expect(hook.current.loading).toBe(false));
    expect(reached.sort()).toEqual(['discover', 'list']);
    expect(hook.current.loadError).toBeNull();
  });

  it('useMachineGitHosts says the cloud machine could not be woken instead of sending', async () => {
    const machineId = 'm-1' as MachineId;
    const reached: string[] = [];
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      reached.push(op.action);
      return { type: 'machine/git-host-control', ok: true, hosts: [] };
    });
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-1',
      machines: [
        {
          id: 'cm-1',
          workspaceId: 'ws-1',
          lodyMachineId: machineId,
          displayName: 'Lody Cloud Machine',
          shape: 'b-16',
          appliedShape: 'b-16',
          lifecycleState: 'ready',
          powerState: 'asleep',
          region: 'sin',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        } as CloudMachineSummary,
      ],
    });
    store.set(setLodyPresenceStatesAtom, {});
    wakeCloudMachine = async () => {
      throw new Error('wake refused');
    };
    const fakeT = ((_key: string, fallback?: string) => fallback ?? '') as unknown as Parameters<
      typeof useMachineGitHosts
    >[2];
    const hook = await mountHook(
      store,
      (p: { machineId: MachineId }) => useMachineGitHosts(p.machineId, true, fakeT),
      { machineId }
    );
    await vi.waitFor(() => expect(hook.current.loading).toBe(false));
    expect(hook.current.loadError).toBe('Could not wake this cloud machine. Try again.');
    expect(reached).toEqual([]);
  });

  it('closes a save at once while a sleeping cloud machine wakes and reports it later', async () => {
    const machineId = 'm-1' as MachineId;
    const saved: string[] = [];
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'upsert') {
        saved.push(op.input.baseUrl);
        return { type: 'machine/git-host-control', ok: true, hosts: [] };
      }
      return { type: 'machine/git-host-control', ok: true, hosts: [], discovered: [] };
    });
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-1',
      machines: [
        {
          id: 'cm-1',
          workspaceId: 'ws-1',
          lodyMachineId: machineId,
          displayName: 'Lody Cloud Machine',
          shape: 'b-16',
          appliedShape: 'b-16',
          lifecycleState: 'ready',
          powerState: 'asleep',
          region: 'sin',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        } as CloudMachineSummary,
      ],
    });
    store.set(setLodyPresenceStatesAtom, {});
    wakeCloudMachine = async () => ({ status: 'waking' });
    const success = vi.spyOn(toast, 'success');

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    activeMounts.push({ root, container });
    const i18n = createInstance();
    // As the app configures it: React escapes, so i18next must not.
    await i18n.init({
      lng: 'en',
      resources: { en: { translation: {} } },
      interpolation: { escapeValue: false },
    });
    await act(async () =>
      root.render(
        <GitHostTestPlatform>
          <Provider store={store}>
            <I18nextProvider i18n={i18n}>
              <GitLabIntegrationPanel />
            </I18nextProvider>
          </Provider>
        </GitHostTestPlatform>
      )
    );
    const buttonNamed = (label: string) =>
      Array.from(document.body.querySelectorAll('button')).find(
        (candidate) =>
          candidate.getAttribute('aria-label') === label || candidate.textContent?.trim() === label
      );
    await act(async () => buttonNamed('Add instance')!.click());
    const url = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="https://git.corp.internal"]'
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        url,
        'https://gitlab.example.test'
      );
      url.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => buttonNamed('Save')!.click());

    // The machine is still asleep and nothing was stored, yet the dialog is gone.
    expect(document.body.textContent).not.toContain('Add GitLab instance');
    expect(saved).toEqual([]);

    await act(async () => {
      store.set(setLodyPresenceStatesAtom, {
        [getLodyMachinePresenceKey(machineId, 'inst-1' as LodyPresenceInstanceId)]: {
          kind: 'machine',
          machineId,
          instanceId: 'inst-1' as LodyPresenceInstanceId,
          updatedAt: getServerNow(),
        },
      });
    });
    await vi.waitFor(() => expect(saved).toEqual(['https://gitlab.example.test']));
    await vi.waitFor(() =>
      expect(success).toHaveBeenCalledWith('Saved on Laptop.', {
        description: 'https://gitlab.example.test',
      })
    );
  });
});
