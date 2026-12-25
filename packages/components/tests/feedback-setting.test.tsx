// @vitest-environment jsdom
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserFeedbackItem } from '@lody/cloud-api';
import { bugReportDialogOpenAtom, userAtom } from '@/atoms';
import { FeedbackSettingsComponent } from '@/components/settings/feedback-setting';
import { click, mount, type Mounted } from '../../ui/test/dom';

const mockUseCloudQuery = vi.fn();
const mockOpenExternalUrl = vi.fn();
const mockUseAppCapability = vi.fn();

vi.mock('@lody/platform/react', () => ({
  useCloudQuery: (...args: unknown[]) => mockUseCloudQuery(...args),
}));

vi.mock('@/lib/app-platform', () => ({
  useAppCapability: (...args: unknown[]) => mockUseAppCapability(...args),
}));

vi.mock('@/lib/native-browser', () => ({
  openExternalUrl: (...args: unknown[]) => mockOpenExternalUrl(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (
      key: string,
      fallback?: string | Record<string, unknown>,
      opts?: Record<string, unknown>
    ) => {
      const template = typeof fallback === 'string' ? fallback : key;
      const values = typeof fallback === 'object' ? fallback : opts;
      if (!values) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(values[k] ?? ''));
    },
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

let mounted: Mounted | null = null;

afterEach(async () => {
  if (mounted) {
    await mounted.unmount();
    mounted = null;
  }
  vi.clearAllMocks();
});

beforeEach(() => {
  mockUseAppCapability.mockReturnValue(true);
});

async function renderWithUser(items: UserFeedbackItem[] | undefined) {
  const store = createStore();
  store.set(userAtom, { id: 'user-1', name: 'Tester', email: 't@example.com' } as never);
  mockUseCloudQuery.mockReturnValue(items);
  mounted = await mount(
    <Provider store={store}>
      <FeedbackSettingsComponent />
    </Provider>
  );
  return { store, container: mounted.container };
}

function findButton(container: HTMLElement, text: RegExp): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find((btn) =>
    text.test(btn.textContent ?? '')
  );
  if (!match) throw new Error(`Button matching ${text} not found`);
  return match;
}

const mixedItems: UserFeedbackItem[] = [
  {
    id: 'fb-fixed-1234',
    source: 'app',
    description: 'Sidebar freezes on resize',
    status: 'fixed',
    publicPrUrl: 'https://github.com/LodyAI/Lody/pull/1234',
    publicPrNumber: 1234,
    fixedInVersion: '0.72.0',
    note: null,
    hasDiagnostics: true,
    createdAt: Date.UTC(2026, 11, 20),
    updatedAt: Date.UTC(2026, 11, 21),
  },
  {
    id: 'fb-progress-2345',
    source: 'mcp',
    description: 'Clarify offline machine error message',
    status: 'in_progress',
    publicPrUrl: 'https://github.com/LodyAI/Lody/pull/1288',
    publicPrNumber: 1288,
    fixedInVersion: null,
    note: 'Updating error copy.',
    hasDiagnostics: false,
    createdAt: Date.UTC(2026, 11, 19),
    updatedAt: Date.UTC(2026, 11, 20),
  },
  {
    id: 'fb-wontfix-5678',
    source: 'mcp',
    description: 'Add server-side full-text search for E2EE rooms',
    status: 'wontfix',
    publicPrUrl: null,
    publicPrNumber: null,
    fixedInVersion: null,
    note: 'Server cannot read encrypted content by design.',
    hasDiagnostics: false,
    createdAt: Date.UTC(2026, 11, 18),
    updatedAt: Date.UTC(2026, 11, 19),
  },
  {
    id: 'fb-open-9012',
    source: 'app',
    description: 'Support keyboard navigation in feedback list',
    status: 'open',
    publicPrUrl: null,
    publicPrNumber: null,
    fixedInVersion: null,
    note: null,
    hasDiagnostics: false,
    createdAt: Date.UTC(2026, 11, 21),
    updatedAt: Date.UTC(2026, 11, 21),
  },
];

describe('FeedbackSettingsComponent', () => {
  it('defaults to All without exposing internal IDs and filters Unresolved vs Resolved items', async () => {
    const { store, container } = await renderWithUser(mixedItems);

    expect(container.textContent).toContain('Sidebar freezes on resize');
    expect(container.textContent).toContain('Clarify offline machine error message');
    expect(container.textContent).toContain('Add server-side full-text search for E2EE rooms');
    expect(container.textContent).toContain('Support keyboard navigation in feedback list');
    expect(container.textContent).not.toContain('fb-fixed');
    expect(container.textContent).toContain('Fixed in v0.72.0');
    expect(container.textContent).toContain('Logs');
    expect(container.textContent).toContain('Server cannot read encrypted content by design.');

    // Filter to Unresolved (open + in_progress)
    await click(findButton(container, /^Unresolved/));
    expect(container.textContent).toContain('Clarify offline machine error message');
    expect(container.textContent).toContain('Support keyboard navigation in feedback list');
    expect(container.textContent).not.toContain('Sidebar freezes on resize');
    expect(container.textContent).not.toContain('Add server-side full-text search for E2EE rooms');

    // Filter to Resolved (fixed + wontfix)
    await click(findButton(container, /^Resolved/));
    expect(container.textContent).toContain('Sidebar freezes on resize');
    expect(container.textContent).toContain('Add server-side full-text search for E2EE rooms');
    expect(container.textContent).not.toContain('Clarify offline machine error message');
    expect(container.textContent).not.toContain('Support keyboard navigation in feedback list');

    await click(findButton(container, /LodyAI\/Lody #1234/i));
    expect(mockOpenExternalUrl).toHaveBeenCalledWith('https://github.com/LodyAI/Lody/pull/1234');

    await click(findButton(container, /Submit feedback/i));
    expect(store.get(bugReportDialogOpenAtom)).toBe(true);
  });

  it('distinguishes an empty filter match from having no feedback submitted at all', async () => {
    const onlyOpen = mixedItems.filter((item) => item.status === 'open');
    const { container } = await renderWithUser(onlyOpen);

    await click(findButton(container, /^Resolved/));
    expect(container.textContent).toContain('No resolved feedback yet.');
    expect(container.textContent).not.toContain('No feedback submitted yet');

    await click(findButton(container, /Show all/i));
    expect(container.textContent).toContain('Support keyboard navigation in feedback list');
  });

  it('hides the filter bar and shows the empty state when no feedback exists', async () => {
    const { store, container } = await renderWithUser([]);
    expect(container.textContent).toContain('No feedback submitted yet');
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    await click(findButton(container, /Submit feedback/i));
    expect(store.get(bugReportDialogOpenAtom)).toBe(true);
  });
});
