import { SessionPrIcon, SidebarRowEndSlot } from '../src/components/sidebar-row-shared';
// @vitest-environment jsdom
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { sessionSendStatusesAtom } from '../src/atoms/session-send-status';
import {
  clearSessionPrMergeStatus,
  OPTIMISTIC_PR_MERGED_TTL_MS,
  OPTIMISTIC_PR_QUEUED_TTL_MS,
  setSessionPrMergeFailed,
  setSessionPrMergedOptimistic,
  setSessionPrMerging,
  setSessionPrQueuedOptimistic,
} from '../src/atoms/session-pr-merge-status';
import { SessionList } from '../src/components/session-list';
import { initI18n } from '../src/i18n';
import { WORKING_HAND_OVER_MS } from '../src/ui/working-status-mark';

const PR_STATUS_CASES = [
  ['open', '.lucide-git-pull-request'],
  ['queued', '.lucide-git-merge-queue'],
  ['merged', '.lucide-git-merge'],
  ['closed', '.lucide-git-pull-request-closed'],
  ['draft', '.lucide-git-pull-request-draft'],
] as const;

const PR_CI_CASES = [
  ['s', 'success', '.lucide-check', '5'],
  ['f', 'failure', '.lucide-x', '5'],
  ['e', 'failure', '.lucide-x', '5'],
  ['p', 'pending', '[data-pr-ci-verdict-slot] > circle', '3.75'],
  ['x', 'expected', '.lucide-circle-dot', '5'],
] as const;

const PR_STATUS_CI_CASES = PR_STATUS_CASES.flatMap(([prStatus, baseSelector]) =>
  PR_CI_CASES.map(([prCiState, verdict, verdictSelector, cutoutRadius]) => ({
    prStatus,
    baseSelector,
    prCiState,
    verdict,
    verdictSelector,
    cutoutRadius,
  }))
);

describe('SessionList PR badge', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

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

  it('opens the in-app PR target instead of GitHub when a handler is provided', () => {
    const onOpenPullRequest = vi.fn();
    const onSelectSession = vi.fn();
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        React.createElement(SessionList, {
          sessions: [
            {
              sessionId: 'session-1',
              title: 'Fix sidebar PR badge',
              repoFullName: 'loro-dev/lody',
              branchName: 'fix/sidebar-pr-badge',
              prUrl: 'https://github.com/loro-dev/lody/pull/42',
              prNumber: 42,
              prStatus: 'open',
              latestMessageAt: '2026-04-22T00:00:00.000Z',
              addedLines: 1,
              deletedLines: 0,
              isWorking: false,
              hasUnreadMessages: false,
              isOffline: false,
              isWaitingPermission: false,
            },
          ],
          repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
          onOpenPullRequest,
          onSelectSession,
        })
      );
    });

    // The inline PR badge was replaced by a row context-menu action ("Open Pull
    // Request"); the PR now lives in the desktop hover info card + context menu.
    const row = container.querySelector('[data-sidebar-session-id="session-1"]');
    expect(row).not.toBeNull();
    flushSync(() => {
      row?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
      );
    });

    const openPrItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find((node) =>
      node.textContent?.includes('Open Pull Request')
    );
    expect(openPrItem).not.toBeUndefined();

    flushSync(() => {
      openPrItem?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    expect(onOpenPullRequest).toHaveBeenCalledWith({
      sessionId: 'session-1',
      repoFullName: 'loro-dev/lody',
      prUrl: 'https://github.com/loro-dev/lody/pull/42',
      prNumber: 42,
    });
    expect(windowOpen).not.toHaveBeenCalled();
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it('replaces diff stats with a Mergeable pill only while the ready session is inactive', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const task = {
      sessionId: 'ready-session',
      title: 'Ready PR',
      repoFullName: 'loro-dev/lody',
      branchName: 'feat/ready-pr',
      prUrl: 'https://github.com/loro-dev/lody/pull/42',
      prStatus: 'open' as const,
      prCiState: 's' as const,
      prReadiness: 'y' as const,
      latestMessageAt: '2026-04-22T00:00:00.000Z',
      addedLines: 12,
      deletedLines: 4,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    };

    flushSync(() => {
      root?.render(
        React.createElement(SessionList, {
          sessions: [task],
          repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
        })
      );
    });

    const row = container.querySelector('[data-sidebar-session-id="ready-session"]');
    expect(row?.querySelector('[data-session-mergeable-pill]')?.textContent).toBe('Mergeable');
    expect(row?.textContent).not.toMatch(/[+-]\d/);
    const anchor = row?.querySelector('[data-session-pr-icon-anchor]');
    expect(anchor).not.toBeNull();
    expect(anchor?.querySelector('.lucide-git-pull-request')).not.toBeNull();
    expect(anchor?.querySelector('[data-session-mergeable-pill]')).toBeNull();

    flushSync(() => {
      root?.render(
        React.createElement(SessionList, {
          sessions: [task],
          repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
          selectedSessionId: 'ready-session',
        })
      );
    });

    const selectedRow = container.querySelector('[data-sidebar-session-id="ready-session"]');
    expect(selectedRow?.querySelector('[data-session-mergeable-pill]')).toBeNull();
    expect(selectedRow?.textContent).not.toMatch(/[+-]\d/);
    const selectedAnchor = selectedRow?.querySelector('[data-session-pr-icon-anchor]');
    expect(selectedAnchor?.querySelector('.lucide-git-pull-request')).not.toBeNull();
  });

  it('keeps the Mergeable pill outside the PR mark and limits it to ready siblings', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const row = (sessionId: string, prReadiness?: 'y') => ({
      sessionId,
      title: sessionId,
      repoFullName: 'loro-dev/lody',
      branchName: sessionId,
      prUrl: `https://github.com/loro-dev/lody/pull/${sessionId}`,
      prStatus: 'open' as const,
      prCiState: 's' as const,
      prReadiness,
      latestMessageAt: '2026-04-22T00:00:00.000Z',
      addedLines: 1,
      deletedLines: 0,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    });

    flushSync(() => {
      root?.render(
        React.createElement(SessionList, {
          sessions: [row('plain'), row('ready', 'y')],
          repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
        })
      );
    });

    const anchorOf = (sessionId: string) =>
      container?.querySelector(
        `[data-sidebar-session-id="${sessionId}"] [data-session-pr-icon-anchor]`
      );
    const plain = anchorOf('plain');
    const ready = anchorOf('ready');
    expect(plain).not.toBeNull();
    expect(ready).not.toBeNull();
    expect(
      container?.querySelector('[data-sidebar-session-id="plain"] [data-session-mergeable-pill]')
    ).toBeNull();
    const readyPill = container?.querySelector(
      '[data-sidebar-session-id="ready"] [data-session-mergeable-pill]'
    );
    expect(readyPill).not.toBeNull();
    expect(ready?.contains(readyPill ?? null)).toBe(false);
  });

  it('keeps a folded repo group telling what its hidden sessions are doing', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const row = (sessionId: string, status: Partial<Record<string, boolean>>) => ({
      sessionId,
      title: sessionId,
      repoFullName: 'loro-dev/lody',
      branchName: sessionId,
      latestMessageAt: '2026-04-22T00:00:00.000Z',
      addedLines: 0,
      deletedLines: 0,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
      ...status,
    });
    const renderList = (collapsed: boolean, sessions: ReturnType<typeof row>[]) => {
      flushSync(() => {
        root?.render(
          React.createElement(
            Provider,
            null,
            React.createElement(SessionList, {
              sessions,
              repos: [{ repoFullName: 'loro-dev/lody', collapsed }],
              onToggleRepoCollapsed: () => undefined,
            })
          )
        );
      });
      return container?.querySelector('[data-sidebar-group-key="loro-dev/lody"]');
    };

    const sessions = [
      row('running', { isWorking: true }),
      row('finished', { hasUnreadMessages: true }),
      row('read'),
    ];
    let header = renderList(false, sessions);
    expect(header?.querySelector('[data-sidebar-group-activity]')).toBeNull();

    header = renderList(true, sessions);
    expect(container.querySelectorAll('[data-sidebar-session-id]')).toHaveLength(0);
    const mark = header?.querySelector('[data-sidebar-group-activity]');
    expect(mark?.querySelector('[data-working-grid]')).not.toBeNull();
    expect(mark?.getAttribute('aria-label')).toBe('1 working · 1 unread');

    // Work stops with nothing new to read: like a row, the group holds its grid
    // briefly in case the unread write is still on its way, then goes quiet.
    vi.useFakeTimers();
    header = renderList(true, [row('read')]);
    expect(header?.querySelector('[data-working-grid]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(WORKING_HAND_OVER_MS);
    });
    expect(header?.querySelector('[data-session-row-indicator]')).toBeNull();
    vi.useRealTimers();
  });

  it('rolls local send failures and uploads into a folded group by row priority', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const store = createStore();
    const row = (sessionId: string, isWorking = false) => ({
      sessionId,
      title: sessionId,
      repoFullName: 'loro-dev/lody',
      latestMessageAt: '2026-04-22T00:00:00.000Z',
      addedLines: 0,
      deletedLines: 0,
      isWorking,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    });
    const status = (state: 'sending' | 'failed') => ({
      state,
      progress: 40,
      sentBytes: 400,
      totalBytes: 1000,
      unsentNewConversation: false,
    });
    const render = (collapsed: boolean) => {
      flushSync(() => {
        root?.render(
          React.createElement(
            Provider,
            { store },
            React.createElement(SessionList, {
              sessions: [row('broken', true), row('running', true), row('uploading')],
              repos: [{ repoFullName: 'loro-dev/lody', collapsed }],
              onToggleRepoCollapsed: () => undefined,
            })
          )
        );
      });
      return container!.querySelector('[data-sidebar-group-key="loro-dev/lody"]');
    };
    const groupMark = () =>
      container!.querySelector<HTMLElement>(
        '[data-sidebar-group-activity] [data-session-row-indicator]'
      );

    flushSync(() => {
      store.set(sessionSendStatusesAtom, {
        broken: status('failed'),
        uploading: status('sending'),
      });
    });
    render(false);
    // Expanded, each row draws its own mark; a failed send outranks the agent working.
    const rowMark = (id: string) =>
      container!.querySelector<HTMLElement>(
        `[data-sidebar-session-id="${id}"] [data-session-row-indicator]`
      );
    expect(rowMark('broken')?.dataset.sessionSendState).toBe('failed');
    expect(rowMark('running')?.querySelector('[data-working-grid]')).not.toBeNull();
    expect(rowMark('uploading')?.querySelector('[data-session-send-ring]')).not.toBeNull();

    const header = render(true);
    expect(groupMark()?.dataset.sessionSendState).toBe('failed');
    expect(header?.querySelector('[data-sidebar-group-activity]')?.getAttribute('aria-label')).toBe(
      '1 not sent · 1 working · 1 sending'
    );

    flushSync(() => {
      store.set(sessionSendStatusesAtom, { uploading: status('sending') });
    });
    expect(groupMark()?.querySelector('[data-working-grid]')).not.toBeNull();
    expect(
      container!.querySelector('[data-sidebar-group-activity]')?.getAttribute('aria-label')
    ).toBe('2 working · 1 sending');
  });

  it.each(PR_STATUS_CI_CASES)(
    'keeps the $prStatus PR glyph masked separately from CI $prCiState',
    ({ prStatus, baseSelector, prCiState, verdict, verdictSelector, cutoutRadius }) => {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      flushSync(() => {
        root?.render(React.createElement(SessionPrIcon, { prStatus, prCiState }));
      });

      const icon = container.querySelector(`svg[data-pr-ci-verdict="${verdict}"]`);
      const baseIcon = icon?.querySelector(baseSelector);
      const cutout = icon?.querySelector('mask circle');
      const verdictIcon = icon?.querySelector(verdictSelector);
      expect(icon).not.toBeNull();
      expect(baseIcon).not.toBeNull();
      const mask = icon?.querySelector('mask');
      expect(baseIcon?.closest('g')?.getAttribute('mask')).toBe(`url(#${mask?.id})`);
      expect(cutout?.getAttribute('cx')).toBe('12');
      expect(cutout?.getAttribute('cy')).toBe('12');
      expect(cutout?.getAttribute('r')).toBe(cutoutRadius);
      expect(verdictIcon).not.toBeNull();
      expect(verdictIcon?.closest('g[mask]')).toBeNull();
      expect(verdictIcon?.parentElement?.getAttribute('transform')).toBe('translate(7 7)');
      expect(icon?.querySelectorAll('rect')).toHaveLength(1);
      expect(icon?.querySelector('rect')?.parentElement).toBe(mask);
      if (verdict === 'pending') {
        expect(verdictIcon?.getAttribute('cx')).toBe('5');
        expect(verdictIcon?.getAttribute('cy')).toBe('5');
        expect(verdictIcon?.getAttribute('r')).toBe('2.5');
        expect(verdictIcon?.getAttribute('fill')).toBe('currentColor');
        expect(icon?.querySelector('.lucide-loader-circle')).toBeNull();
      }
    }
  );
  it('shows merging spinner, optimistic merged icon, and failed alert in the sidebar row', () => {
    vi.useFakeTimers();
    const store = createStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        React.createElement(
          Provider,
          { store },
          React.createElement(SessionList, {
            repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
            sessions: [
              {
                sessionId: 'session-merge',
                title: 'Mergeable PR',
                repoFullName: 'loro-dev/lody',
                branchName: 'feat/merge-feedback',
                prUrl: 'https://github.com/loro-dev/lody/pull/42',
                prNumber: 42,
                prStatus: 'open',
                prReadiness: 'y',
                latestMessageAt: '2026-04-22T00:00:00.000Z',
                addedLines: 5,
                deletedLines: 1,
                isWorking: false,
                hasUnreadMessages: false,
                isOffline: false,
                isWaitingPermission: false,
              },
            ],
          })
        )
      );
    });

    const row = () =>
      container!.querySelector<HTMLElement>('[data-sidebar-session-id="session-merge"]');
    expect(row()?.querySelector('[data-session-mergeable-pill]')).not.toBeNull();

    flushSync(() => {
      setSessionPrMerging(store, 'session-merge', { prNumber: 42, repoFullName: 'loro-dev/lody' });
    });
    expect(row()?.querySelector('[data-session-mergeable-pill]')).toBeNull();
    const mergingIndicator = row()?.querySelector<HTMLElement>('[data-session-row-indicator]');
    expect(mergingIndicator?.dataset.sessionPrMergePhase).toBe('merging');
    expect(mergingIndicator?.getAttribute('aria-label')).toBe('Merging PR #42…');
    expect(
      mergingIndicator
        ?.querySelector('[data-session-send-ring]')
        ?.getAttribute('data-session-send-ring')
    ).toBe('indeterminate');

    flushSync(() => {
      setSessionPrMergedOptimistic(store, 'session-merge', {
        prNumber: 42,
        repoFullName: 'loro-dev/lody',
      });
    });
    expect(row()?.querySelector('[data-session-row-indicator]')).toBeNull();
    expect(row()?.querySelector('[data-session-mergeable-pill]')).toBeNull();
    expect(row()?.querySelector('.lucide-git-merge')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(OPTIMISTIC_PR_MERGED_TTL_MS);
    });
    expect(row()?.querySelector('[data-session-mergeable-pill]')).not.toBeNull();

    flushSync(() => {
      setSessionPrMergeFailed(store, 'session-merge', {
        prNumber: 42,
        repoFullName: 'loro-dev/lody',
        error: 'Merge conflict',
      });
    });
    const failedIndicator = row()?.querySelector<HTMLElement>('[data-session-row-indicator]');
    expect(failedIndicator?.dataset.sessionPrMergePhase).toBe('failed');
    expect(failedIndicator?.getAttribute('aria-label')).toBe(
      'Failed to merge PR #42: Merge conflict'
    );
    expect(failedIndicator?.querySelector('.lucide-circle-alert')).not.toBeNull();

    flushSync(() => {
      clearSessionPrMergeStatus(store, 'session-merge', 'failed');
    });
    expect(row()?.querySelector('[data-session-row-indicator]')).toBeNull();

    flushSync(() => {
      setSessionPrQueuedOptimistic(store, 'session-merge', {
        prNumber: 42,
        repoFullName: 'loro-dev/lody',
      });
    });
    expect(row()?.querySelector('.lucide-git-merge-queue')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(OPTIMISTIC_PR_QUEUED_TTL_MS);
    });
    expect(row()?.querySelector('.lucide-git-merge-queue')).toBeNull();
    expect(row()?.querySelector('[data-session-mergeable-pill]')).not.toBeNull();
    vi.useRealTimers();
  });

  it('never shows the Mergeable pill when PR status is queued', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        React.createElement(SessionList, {
          repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
          sessions: [
            {
              sessionId: 'queued-session',
              title: 'Queued PR',
              repoFullName: 'loro-dev/lody',
              branchName: 'feat/queued-pr',
              prUrl: 'https://github.com/loro-dev/lody/pull/42',
              prStatus: 'queued',
              prCiState: 's',
              prReadiness: 'y',
              latestMessageAt: '2026-04-22T00:00:00.000Z',
              addedLines: 4,
              deletedLines: 1,
              isWorking: false,
              hasUnreadMessages: false,
              isOffline: false,
              isWaitingPermission: false,
            },
          ],
        })
      );
    });

    const row = container.querySelector('[data-sidebar-session-id="queued-session"]');
    expect(row?.querySelector('[data-session-mergeable-pill]')).toBeNull();
    expect(row?.querySelector('.lucide-git-merge-queue')).not.toBeNull();
  });

  it('yields optimistic queued icon in SidebarRowEndSlot once persisted PR status is merged, closed, or queued', () => {
    vi.useFakeTimers();
    const store = createStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    setSessionPrQueuedOptimistic(store, 'session-end-slot', {
      prNumber: 42,
      repoFullName: 'loro-dev/lody',
    });

    const renderSlot = (prStatus: 'open' | 'merged' | 'closed' | 'queued') => {
      flushSync(() => {
        root?.render(
          React.createElement(
            Provider,
            { store },
            React.createElement(SidebarRowEndSlot, {
              sessionId: 'session-end-slot',
              prStatus,
              restIcon: React.createElement(
                'span',
                { 'data-testid': 'rest-icon' },
                React.createElement(SessionPrIcon, {
                  compact: true,
                  prStatus,
                  prCiState: prStatus === 'queued' ? 's' : undefined,
                })
              ),
            })
          )
        );
      });
    };

    renderSlot('open');
    expect(container.querySelector('[data-testid="rest-icon"]')).toBeNull();
    expect(container.querySelector('.lucide-git-merge-queue')).not.toBeNull();

    for (const settledStatus of ['merged', 'closed', 'queued'] as const) {
      renderSlot(settledStatus);
      const rest = container.querySelector('[data-testid="rest-icon"]');
      expect(rest).not.toBeNull();
      if (settledStatus === 'merged') {
        expect(rest?.querySelector('.lucide-git-merge')).not.toBeNull();
        expect(container.querySelector('.lucide-git-merge-queue')).toBeNull();
      } else if (settledStatus === 'closed') {
        expect(rest?.querySelector('.lucide-git-pull-request-closed')).not.toBeNull();
        expect(container.querySelector('.lucide-git-merge-queue')).toBeNull();
      } else {
        expect(rest?.querySelector('.lucide-git-merge-queue')).not.toBeNull();
        expect(rest?.querySelector('[data-pr-ci-verdict="success"]')).not.toBeNull();
      }
    }

    vi.useRealTimers();
  });

  it('shows failed-turn indicator only when idle, yielding to working and permission states', () => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderWith = (overrides: {
      isWorking?: boolean;
      isWaitingPermission?: boolean;
      hasFailedTurn?: boolean;
      hasUnreadMessages?: boolean;
    }) => {
      flushSync(() => {
        root?.render(
          React.createElement(SessionList, {
            sessions: [
              {
                sessionId: 'session-failed',
                title: 'Failed turn priority',
                repoFullName: 'loro-dev/lody',
                branchName: 'main',
                latestMessageAt: '2026-04-22T00:00:00.000Z',
                addedLines: 0,
                deletedLines: 0,
                isWorking: overrides.isWorking ?? false,
                hasUnreadMessages: overrides.hasUnreadMessages ?? false,
                isOffline: false,
                isWaitingPermission: overrides.isWaitingPermission ?? false,
                hasFailedTurn: overrides.hasFailedTurn ?? false,
              },
            ],
            repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
          })
        );
      });
    };

    const indicator = () =>
      container!.querySelector<HTMLElement>(
        '[data-sidebar-session-id="session-failed"] [data-session-row-indicator]'
      );

    renderWith({ hasFailedTurn: true, hasUnreadMessages: true });
    expect(indicator()?.hasAttribute('data-session-failed-turn')).toBe(true);
    expect(indicator()?.querySelector('.lucide-circle-alert')).not.toBeNull();

    renderWith({ isWorking: true, hasFailedTurn: true });
    expect(indicator()?.hasAttribute('data-session-failed-turn')).toBe(false);
    expect(indicator()?.querySelector('.lucide-circle-alert')).toBeNull();

    renderWith({ isWaitingPermission: true, hasFailedTurn: true });
    expect(indicator()?.querySelector('.lucide-hand')).not.toBeNull();
    expect(indicator()?.querySelector('.lucide-circle-alert')).toBeNull();

    renderWith({ hasFailedTurn: false, hasUnreadMessages: false });
    act(() => {
      vi.advanceTimersByTime(WORKING_HAND_OVER_MS);
    });
    expect(indicator()).toBeNull();
    vi.useRealTimers();
  });
});
