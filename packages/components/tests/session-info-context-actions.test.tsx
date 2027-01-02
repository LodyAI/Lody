// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import {
  resolveSessionPullRequestHistory,
  type SessionMeta,
  type SessionPullRequestMeta,
} from '@lody/shared';
import { writeTextToClipboard } from '../src/lib/clipboard';
import { ContextChip } from '../src/components/sessions/session-info-chips';

vi.mock('../src/lib/clipboard', () => ({
  writeTextToClipboard: vi.fn(() => Promise.resolve(true)),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn() },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class TestPointerEvent extends MouseEvent {
  readonly pointerType: string;

  constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? '';
  }
}

describe('ContextChip actions', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(globalThis, 'PointerEvent', {
      configurable: true,
      value: TestPointerEvent,
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('keeps PR, branch, and All Changes as independent click targets', async () => {
    const onOpenPr = vi.fn();
    const onOpenAllChanges = vi.fn();
    const branch = 'fix/acp-capability-authority';

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          branch,
          pr: {
            url: 'https://github.com/loro-dev/lody/pull/2894',
            status: 'open',
          } as SessionPullRequestMeta,
          diffStat: { add: 1048, del: 821 },
          onOpenPr,
          onOpenAllChanges,
        })
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    const prButton = buttons.find((button) => button.textContent?.includes('#2894'));
    const branchButton = buttons.find((button) => button.textContent?.includes(branch));
    const diffButton = buttons.find((button) => button.textContent?.includes('+1048'));

    expect(prButton).toBeInstanceOf(HTMLButtonElement);
    expect(branchButton).toBeInstanceOf(HTMLButtonElement);
    expect(diffButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => prButton?.click());
    expect(onOpenPr).toHaveBeenCalledTimes(1);
    expect(onOpenAllChanges).not.toHaveBeenCalled();
    expect(writeTextToClipboard).not.toHaveBeenCalled();

    await act(async () => branchButton?.click());
    expect(writeTextToClipboard).toHaveBeenCalledWith(branch);
    expect(onOpenPr).toHaveBeenCalledTimes(1);
    expect(onOpenAllChanges).not.toHaveBeenCalled();

    await act(async () => diffButton?.click());
    expect(onOpenAllChanges).toHaveBeenCalledTimes(1);
    expect(onOpenPr).toHaveBeenCalledTimes(1);
  });

  it('labels the PR with the number in its URL', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          branch: 'feature',
          pr: {
            url: 'https://github.com/loro-dev/lody/pull/2894',
            status: 'open',
            number: 12,
          } as SessionPullRequestMeta,
          onOpenPr: vi.fn(),
        })
      );
    });

    expect(container.textContent).toContain('#2894');
    expect(container.textContent).not.toContain('#12');
  });

  it('summarizes CI from session metadata even when live runs disagree', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          branch: 'feature',
          pr: {
            url: 'https://github.com/loro-dev/lody/pull/2894',
            status: 'open',
          } as SessionPullRequestMeta,
          onOpenPr: vi.fn(),
          prCiState: 's',
          prCiRuns: [{ name: 'test', status: 'failure' }],
        })
      );
    });

    expect(
      container.querySelector('[data-pr-ci-verdict]')?.getAttribute('data-pr-ci-verdict')
    ).toBe('success');
    expect(
      container.querySelector('button[aria-label^="CI checks"]')?.getAttribute('aria-label')
    ).toBe('CI checks · CI passed');
  });

  it('gives no CI verdict when session metadata has no CI code yet', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          branch: 'feature',
          pr: {
            url: 'https://github.com/loro-dev/lody/pull/2894',
            status: 'open',
          } as SessionPullRequestMeta,
          onOpenPr: vi.fn(),
          prCiRuns: [{ name: 'test', status: 'failure' }],
        })
      );
    });

    expect(container.querySelector('[data-pr-ci-verdict]')).toBeNull();
    expect(
      container.querySelector('button[aria-label^="CI checks"]')?.getAttribute('aria-label')
    ).toBe('CI checks');
  });

  it('labels merge queue check runs and surfaces ejection notices in PrCiPill', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          branch: 'feature',
          pr: { url: 'https://github.com/loro-dev/lody/pull/2894', status: 'queued' },
          onOpenPr: vi.fn(),
          prCiState: 'f',
          prCiSource: 'merge-queue',
          prCiNotice: 'Removed from merge queue · timeout',
          prCiRuns: [{ name: 'merge-group-ci', status: 'failure' }],
        })
      );
    });
    const pill = container.querySelector<HTMLButtonElement>('button[aria-label^="CI checks"]');
    expect(pill?.getAttribute('aria-label')).toBe('CI checks · Merge queue · CI failed');
    await act(async () => {
      pill?.click();
    });
    expect(document.body.querySelector('[data-pr-ci-notice]')?.textContent).toBe(
      'Removed from merge queue · timeout'
    );
  });

  it('keeps a demoted merge action reachable from the overflow menu', async () => {
    // Merge is a split button only while it leads. Unpublished work outranks it,
    // and the overflow list used to filter merge actions out entirely — which
    // would leave a proven-ready PR unmergeable from the bar on exactly the
    // sessions that rank Commit & Push first. Demoted, it collapses to one item
    // performing the already-selected method.
    const onMerge = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          actions: [
            { id: 'commit-and-push', label: 'Commit & Push', onClick: vi.fn() },
            { kind: 'merge', id: 'merge', method: 'squash', onMerge, onSelectMethod: vi.fn() },
          ],
        })
      );
    });

    expect(container.querySelector('[data-pr-merge-control]')).toBeNull();
    const menuButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]'
    );
    await act(async () => {
      menuButton?.dispatchEvent(
        new TestPointerEvent('mousedown', {
          bubbles: true,
          button: 0,
          pointerType: 'mouse',
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    const mergeItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.includes('Squash and merge')
    );
    expect(mergeItem).toBeInstanceOf(HTMLElement);
    await act(async () => mergeItem?.click());
    expect(onMerge).toHaveBeenCalledWith('squash');
  });

  it('renders the compact merge split button and switches methods without merging', async () => {
    const onMerge = vi.fn();
    const onSelectMethod = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          pr: {
            url: 'https://github.com/loro-dev/lody/pull/2894',
            status: 'open',
          } as SessionPullRequestMeta,
          actions: [
            {
              kind: 'merge',
              id: 'merge',
              method: 'merge',
              onMerge,
              onSelectMethod,
            },
          ],
        })
      );
    });

    const mergeControl = container.querySelector('[data-pr-merge-control]');
    const buttons = Array.from(mergeControl?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    const mergeButton = buttons.find((button) =>
      button.textContent?.includes('Merge pull request')
    );
    const methodButton = buttons.find(
      (button) => button.getAttribute('aria-label') === 'Choose merge method'
    );
    expect(mergeControl).not.toBeNull();
    expect(mergeButton).toBeInstanceOf(HTMLButtonElement);
    expect(methodButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => mergeButton?.click());
    expect(onMerge).toHaveBeenCalledWith('merge');

    await act(async () => {
      methodButton?.dispatchEvent(
        new TestPointerEvent('mousedown', {
          bubbles: true,
          button: 0,
          pointerType: 'mouse',
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    const squashItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')
    ).find((item) => item.textContent?.includes('Squash and merge'));
    expect(squashItem).toBeInstanceOf(HTMLElement);
    await act(async () => squashItem?.click());
    expect(onSelectMethod).toHaveBeenCalledWith('squash');
    expect(onMerge).toHaveBeenCalledTimes(1);
  });

  it('lists every PR from the marker once a newer PR has taken the stage', async () => {
    const older = 'https://github.com/loro-dev/lody/pull/2890';
    const current = 'https://github.com/loro-dev/lody/pull/2894';
    const history = resolveSessionPullRequestHistory({
      pullRequests: [
        { url: older, status: 'merged' },
        { url: current, status: 'open' },
      ],
    } as SessionMeta);
    const onOpenPr = vi.fn();
    const onOpenHistoryPr = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          branch: 'feature',
          pr: history[0]!.pr,
          prHistory: history,
          onOpenPr,
          onOpenHistoryPr,
        })
      );
    });

    const marker = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('#2894')
    );
    expect(marker).toBeInstanceOf(HTMLButtonElement);
    expect(container.textContent).not.toContain('#2890');

    await act(async () => marker?.click());
    expect(onOpenPr).not.toHaveBeenCalled();
    const rows = () => Array.from(document.body.querySelectorAll<HTMLButtonElement>('li button'));
    expect(rows().map((row) => row.title)).toEqual([current, older]);

    await act(async () => rows()[1]?.click());
    expect(onOpenHistoryPr).toHaveBeenCalledWith(expect.objectContaining({ url: older }));
    expect(onOpenPr).not.toHaveBeenCalled();

    await act(async () => marker?.click());
    await act(async () => rows()[0]?.click());
    expect(onOpenPr).toHaveBeenCalledTimes(1);
  });

  const openMenu = async (trigger: HTMLButtonElement | null, expectedSelector: string) => {
    expect(trigger).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      trigger?.dispatchEvent(
        new TestPointerEvent('mousedown', { bubbles: true, button: 0, pointerType: 'mouse' })
      );
    });
    return vi.waitFor(() => {
      const node = document.querySelector<HTMLElement>(expectedSelector);
      expect(node).not.toBeNull();
      return node!;
    });
  };

  it('exposes Auto delivery inside the More menu alongside a single primary action', async () => {
    const onOpen = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          branch: 'feat/more-menu',
          actions: [{ id: 'create-pr', label: 'Create PR', onClick: vi.fn() }],
          autoDelivery: {
            active: false,
            hasOpenPr: false,
            onOpen,
          },
        })
      );
    });

    const deliveryItem = await openMenu(
      container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]'),
      '[data-auto-delivery-menu-item="off"]'
    );
    expect(deliveryItem.textContent).toContain('Auto delivery…');
    expect(deliveryItem.textContent).toContain('No PR');
    await act(async () => deliveryItem.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('renders a standalone More button for Auto delivery when no primary action is present', async () => {
    const onOpen = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          branch: 'feat/clean-branch',
          actions: [],
          autoDelivery: {
            active: false,
            hasOpenPr: false,
            onOpen,
          },
        })
      );
    });

    const deliveryItem = await openMenu(
      container.querySelector<HTMLButtonElement>('[data-context-more-trigger]'),
      '[data-auto-delivery-menu-item="off"]'
    );
    await act(async () => deliveryItem.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('keeps Auto delivery reachable inside both Merge and Merge Queue split menus', async () => {
    const onOpen = vi.fn();
    const onSelectMethod = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          pr: {
            url: 'https://github.com/loro-dev/lody/pull/2894',
            status: 'open',
          } as SessionPullRequestMeta,
          actions: [
            {
              kind: 'merge',
              id: 'merge',
              method: 'squash',
              mode: 'merge',
              onMerge: vi.fn(),
              onSelectMethod,
            },
          ],
          autoDelivery: {
            active: true,
            onOpen,
          },
        })
      );
    });

    const mergeDeliveryItem = await openMenu(
      container.querySelector<HTMLButtonElement>('button[aria-label="Choose merge method"]'),
      '[data-auto-delivery-menu-item="on"]'
    );
    expect(document.querySelectorAll('[role="menuitemradio"]').length).toBe(3);
    expect(mergeDeliveryItem.textContent).toContain('Active');
    await act(async () => mergeDeliveryItem.click());
    expect(onOpen).toHaveBeenCalledTimes(1);

    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          pr: {
            url: 'https://github.com/loro-dev/lody/pull/2894',
            status: 'open',
          } as SessionPullRequestMeta,
          actions: [
            {
              kind: 'merge',
              id: 'merge',
              method: 'squash',
              mode: 'merge-queue',
              onMerge: vi.fn(),
            },
          ],
          autoDelivery: {
            active: true,
            onOpen,
          },
        })
      );
    });

    const queueDeliveryItem = await openMenu(
      container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]'),
      '[data-auto-delivery-menu-item="on"]'
    );
    await act(async () => queueDeliveryItem.click());
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('keeps an unavailable Auto delivery menu item disabled and explained', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          branch: 'feat/e2ee',
          actions: [],
          autoDelivery: {
            active: false,
            disabledReason: 'encrypted-workspace',
          },
        })
      );
    });

    const deliveryItem = await openMenu(
      container.querySelector<HTMLButtonElement>('[data-context-more-trigger]'),
      '[data-auto-delivery-disabled-reason="encrypted-workspace"]'
    );
    expect(deliveryItem.getAttribute('aria-disabled')).toBe('true');
    expect(deliveryItem.getAttribute('aria-description')).toBe(
      'Encrypted workspaces do not observe pull requests yet.'
    );
  });

  it('shows an inline branch icon only when the leading icon is not already the fallback branch', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'LodyAI/Lody',
          branch: 'session/4083c1f2',
          workspaceLocation: { kind: 'github-worktree', path: '/tmp/lody' },
        })
      );
    });
    expect(container.querySelector('[data-context-branch-icon]')).not.toBeNull();
    expect(container.textContent).toContain('LodyAI/Lody');
    expect(container.textContent).toContain('session/4083c1f2');

    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'LodyAI/Lody',
          branch: 'session/4083c1f2',
          workspaceLocation: null,
        })
      );
    });
    expect(container.querySelector('[data-context-branch-icon]')).toBeNull();
  });

  it('groups PR and CI into one capsule without duplicating the CI verdict badge, and omits redundant projectName when branch is shown', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'LodyAI/Lody',
          branch: 'session/4083c1f2',
          workspaceLocation: { kind: 'github-worktree', path: '/tmp/lody' },
          pr: {
            url: 'https://github.com/LodyAI/Lody/pull/2894',
            status: 'open',
          } as SessionPullRequestMeta,
          onOpenPr: vi.fn(),
          prCiState: 's',
          prCiRuns: [{ name: 'test', status: 'success' }],
        })
      );
    });

    const prCiGroup = container.querySelector('[data-context-pr-ci-group]');
    expect(prCiGroup).not.toBeNull();
    expect(prCiGroup?.querySelector('button[aria-label^="CI checks"]')).not.toBeNull();
    // Expanded icon omits the corner CI badge while PrCiPill is shown; compact icon keeps it for <420px bars.
    expect(
      container.querySelector('[data-context-pr-icon="expanded"] [data-pr-ci-verdict]')
    ).toBeNull();
    expect(
      container
        .querySelector('[data-context-pr-icon="compact"] [data-pr-ci-verdict]')
        ?.getAttribute('data-pr-ci-verdict')
    ).toBe('success');
    expect(container.querySelectorAll('[data-pr-ci-verdict]')).toHaveLength(1);
    expect(container.textContent).not.toContain('LodyAI/Lody');
    expect(container.querySelector('button[aria-label="LodyAI/Lody · GitHub"]')).not.toBeNull();
    expect(container.textContent).toContain('session/4083c1f2');
    expect(container.querySelector('[data-context-branch-icon]')).not.toBeNull();

    // Without workspaceLocation, projectName stays inline alongside the PR so repo identity is not lost.
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'LodyAI/Lody',
          branch: 'session/4083c1f2',
          workspaceLocation: null,
          pr: {
            url: 'https://github.com/LodyAI/Lody/pull/2894',
            status: 'open',
          } as SessionPullRequestMeta,
          onOpenPr: vi.fn(),
        })
      );
    });
    expect(container.textContent).toContain('LodyAI/Lody');

    // Without live CI runs, metadata CI stays on SessionPrIcon; without a branch (e.g. mobile), projectName stays visible.
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'LodyAI/Lody',
          branch: null,
          workspaceLocation: { kind: 'github-worktree', path: '/tmp/lody' },
          pr: {
            url: 'https://github.com/LodyAI/Lody/pull/2894',
            status: 'open',
          } as SessionPullRequestMeta,
          onOpenPr: vi.fn(),
          prCiState: 's',
        })
      );
    });
    expect(container.textContent).toContain('LodyAI/Lody');
    expect(
      container.querySelector('[data-pr-ci-verdict]')?.getAttribute('data-pr-ci-verdict')
    ).toBe('success');
  });

  it('keeps the same button mounted across ready-for-review pending and merge handoff', async () => {
    const onMarkReady = vi.fn();
    const onMerge = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const pr = {
      url: 'https://github.com/loro-dev/lody/pull/2894',
      status: 'draft' as const,
    } as SessionPullRequestMeta;

    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          pr,
          actions: [
            {
              id: 'ready-for-review',
              label: 'Ready for review',
              onClick: onMarkReady,
            },
          ],
        })
      );
    });

    const initialButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('Ready for review')
    );
    expect(initialButton).toBeInstanceOf(HTMLButtonElement);
    expect(initialButton?.disabled).toBe(false);

    // Pending state keeps the exact label in flow, disables clicks, and sets aria-busy.
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          pr,
          actions: [
            {
              id: 'ready-for-review',
              label: 'Ready for review',
              onClick: onMarkReady,
              disabled: true,
              isPending: true,
            },
          ],
        })
      );
    });

    expect(initialButton?.isConnected).toBe(true);
    expect(initialButton?.textContent).toContain('Ready for review');
    expect(initialButton?.disabled).toBe(true);
    expect(initialButton?.getAttribute('aria-busy')).toBe('true');

    await act(async () => initialButton?.click());
    expect(onMarkReady).not.toHaveBeenCalled();

    // Handoff to Merge reuses the exact same action shell and button element.
    await act(async () => {
      root?.render(
        createElement(ContextChip, {
          mode: 'stage',
          projectName: 'loro-dev/lody',
          pr: { ...pr, status: 'open' },
          actions: [
            {
              kind: 'merge',
              id: 'merge',
              method: 'squash',
              onMerge,
              onSelectMethod: vi.fn(),
            },
          ],
        })
      );
    });

    expect(initialButton?.isConnected).toBe(true);
    expect(container.querySelector('[data-pr-merge-control]')).not.toBeNull();
    expect(initialButton?.textContent).toContain('Squash and merge');
    expect(initialButton?.disabled).toBe(false);
    expect(initialButton?.getAttribute('aria-busy')).toBeNull();

    await act(async () => initialButton?.click());
    expect(onMerge).toHaveBeenCalledWith('squash');
  });
});
