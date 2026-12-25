// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AnnualReviewInvitationCard,
  AnnualReviewReport,
  formatAnnualReviewMarkdown,
} from '../src/components/annual-review';
import { initI18n } from '../src/i18n';
import { buildAnnualReviewModel, buildSampleAnnualReviewModel } from '../src/lib/annual-review';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('AnnualReviewReport', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function renderReport(options?: {
    readonly mode?: 'workspace' | 'sample';
    readonly hasWorkspaceData?: boolean;
    readonly onModeChange?: (mode: 'workspace' | 'sample') => void;
    readonly onYearChange?: (year: number) => void;
    readonly model?: ReturnType<typeof buildSampleAnnualReviewModel>;
  }) {
    const model = options?.model ?? {
      ...buildSampleAnnualReviewModel(2026, 'Lody Studio'),
      availableYears: [2025, 2026],
      source: options?.mode ?? 'workspace',
    };
    const onModeChange = options?.onModeChange ?? vi.fn();
    const onYearChange = options?.onYearChange ?? vi.fn();

    act(() => {
      root.render(
        <AnnualReviewReport
          model={model}
          hasWorkspaceData={options?.hasWorkspaceData ?? true}
          mode={options?.mode ?? 'workspace'}
          onModeChange={onModeChange}
          onYearChange={onYearChange}
        />
      );
    });

    return { model, onModeChange, onYearChange };
  }

  it('renders the editorial monograph sections with real metrics and repositories', () => {
    renderReport();

    expect(container.textContent).toContain('A year of building in parallel');
    expect(container.textContent).toContain('The rhythm of your days');
    expect(container.textContent).toContain('The crew beside you');
    expect(container.textContent).toContain('When you found flow');
    expect(container.textContent).toContain('Where you left your mark');
    expect(container.textContent).toContain('LodyAI/lody');
    expect(container.textContent).toContain('Claude Code');
    expect(container.textContent).toContain('MacBook Pro M4');
    expect(container.textContent).toContain(
      'Optical workspace engine & parallel worktree dispatch'
    );
  });

  it('inspects an individual day when clicked on the contribution heatmap', () => {
    const { model } = renderReport();
    const callout = container.querySelector('[data-testid="annual-review-day-callout"]');
    expect(callout?.textContent).toContain('Busiest day');

    const activeDay = model.calendar.days.find(
      (day) => day.sessions > 0 && day.date !== model.calendar.peakDay?.date
    );
    expect(activeDay).toBeDefined();

    const cell = container.querySelector(`rect[aria-label^="${activeDay!.date}:"]`);
    expect(cell).not.toBeNull();

    act(() => {
      cell!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(callout?.textContent).not.toContain('Busiest day');
    expect(callout?.textContent).toContain(`${activeDay!.sessions} session`);
  });

  it('switches years and toggles workspace vs sample preview', () => {
    const onYearChange = vi.fn();
    const onModeChange = vi.fn();
    renderReport({ mode: 'sample', hasWorkspaceData: true, onYearChange, onModeChange });

    expect(container.querySelector('[data-testid="annual-review-sample-banner"]')).not.toBeNull();

    const tab2025 = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (btn) => btn.textContent?.trim() === '2025'
    );
    expect(tab2025).toBeDefined();
    act(() => {
      tab2025!.click();
    });
    expect(onYearChange).toHaveBeenCalledWith(2025);

    const switchBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Switch to your workspace')
    );
    expect(switchBtn).toBeDefined();
    act(() => {
      switchBtn!.click();
    });
    expect(onModeChange).toHaveBeenCalledWith('workspace');
  });

  it('copies a complete Markdown annual report to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const { model } = renderReport();
    const copyButton = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Copy Markdown')
    );
    expect(copyButton).toBeDefined();

    await act(async () => {
      copyButton!.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const written = writeText.mock.calls[0]?.[0] as string;
    expect(written).toBe(formatAnnualReviewMarkdown(model, 'en'));
    expect(written).toContain(`# ${model.year} Annual Report — Lody Studio`);
    expect(written).toContain('`LodyAI/lody`');
    expect(written).toContain('## Agent Fleet');
  });

  it('opens the share summary card dialog and honors privacy toggles', () => {
    renderReport();

    const shareButton = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Share summary card')
    );
    expect(shareButton).toBeDefined();

    act(() => {
      shareButton!.click();
    });

    const card = document.querySelector('[data-testid="annual-review-share-card"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('LodyAI/lody');
    expect(card?.textContent).toContain('Lines changed');

    const switches = Array.from(document.querySelectorAll('button[role="switch"]'));
    expect(switches.length).toBeGreaterThanOrEqual(2);

    act(() => {
      (switches[0] as HTMLButtonElement).click();
    });
    expect(card?.textContent).not.toContain('LodyAI/lody');
    expect(card?.textContent).toContain('Computed locally in Lody');

    act(() => {
      (switches[1] as HTMLButtonElement).click();
    });
    expect(card?.textContent).toContain('Agent runtime');
  });

  it('renders cleanly for a sparse single-session workspace with zero PRs', () => {
    const sparse = buildAnnualReviewModel({
      year: 2026,
      workspaceName: 'Solo Studio',
      sessions: [
        {
          id: 'solo-1',
          title: 'Initial workspace setup',
          createdAt: '2026-06-10T10:00:00.000Z',
          lastMessageAt: Date.parse('2026-06-10T10:30:00.000Z'),
          machineId: 'm1',
          cliType: 'builtin',
          agentType: 'claude',
          diffStats: { allChange: { add: 120, del: 15 } },
        },
      ],
    });

    renderReport({ model: sparse, mode: 'workspace', hasWorkspaceData: true });

    expect(container.textContent).toContain('Solo Studio');
    expect(container.textContent).toContain('No PRs tracked');
    expect(container.textContent).toContain('No linked repositories recorded in this year.');
  });

  it('renders the landing invitation card and fires open and dismiss actions', () => {
    const onOpen = vi.fn();
    const onDismiss = vi.fn();

    act(() => {
      root.render(
        <AnnualReviewInvitationCard
          year={2026}
          tone="light"
          teaserSessions={0}
          teaserLines={0}
          onOpen={onOpen}
          onDismiss={onDismiss}
        />
      );
    });

    expect(container.textContent).toContain('Your 2026 annual report is ready.');
    const openBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Open review')
    );
    const dismissBtn = container.querySelector('button[aria-label="Dismiss annual review prompt"]');
    expect(openBtn).toBeDefined();
    expect(dismissBtn).not.toBeNull();

    act(() => {
      openBtn!.click();
      (dismissBtn as HTMLButtonElement).click();
    });

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
