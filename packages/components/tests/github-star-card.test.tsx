// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { SessionMeta, WorkspaceId } from '@lody/shared';

vi.mock('../src/components/mentions/mention-session-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSessionMentionItems: () => [],
}));
vi.mock('../src/components/mentions/mention-agent-role-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRoleMentionItems: () => [],
}));
vi.mock('../src/lib/native-browser', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  openExternalUrl: vi.fn(() => Promise.resolve()),
}));

import { currentWorkspaceIdAtom, userAtom } from '../src/atoms';
import { docMetaCacheReadyAtom, sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { ChatLandingView } from '../src/components/chat/chat-landing-view';
import {
  GITHUB_STAR_CARD_STORAGE_KEY,
  GitHubStarCardHost,
} from '../src/components/chat/github-star-card';
import { sidebarPromoBannerVisibleAtom } from '../src/components/sidebar-promo-banner';
import { initI18n } from '../src/i18n';
import {
  GITHUB_STAR_DISMISS_COOLDOWN_MS,
  GITHUB_STAR_IMPRESSION_DEDUPE_WINDOW_MS,
  GITHUB_STAR_IMPRESSION_DWELL_MS,
  GITHUB_STAR_PASSIVE_SNOOZE_MS,
  createGitHubStarCardState,
  hasEarnedGitHubStarAsk,
  markGitHubStarCardClicked,
  markGitHubStarCardDismissed,
  normalizeGitHubStarCardState,
  recordGitHubStarCardImpression,
  resolveGitHubStarCardBlockReason,
  type GitHubStarEngagementSignals,
} from '../src/lib/github-star-card-policy';
import { LODY_GITHUB_URL } from '../src/lib/lody-urls';
import { openExternalUrl } from '../src/lib/native-browser';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const DAY_MS = 24 * 60 * 60 * 1_000;
const BASE_NOW_MS = new Date(2026, 11, 3, 12, 0, 0).getTime();

const EARNED_HABIT: GitHubStarEngagementSignals = {
  activeDays: 3,
  totalSessions: 5,
  linesChanged: 120,
  mergedPrs: 0,
};

describe('github-star-card-policy', () => {
  it('requires real multi-day habit or shipped work before asking', () => {
    expect(
      hasEarnedGitHubStarAsk({ activeDays: 0, totalSessions: 0, linesChanged: 0, mergedPrs: 0 })
    ).toBe(false);
    expect(
      hasEarnedGitHubStarAsk({
        activeDays: 1,
        totalSessions: 12,
        linesChanged: 2_000,
        mergedPrs: 2,
      })
    ).toBe(false);
    expect(
      hasEarnedGitHubStarAsk({ activeDays: 3, totalSessions: 4, linesChanged: 80, mergedPrs: 0 })
    ).toBe(false);

    expect(hasEarnedGitHubStarAsk(EARNED_HABIT)).toBe(true);
    expect(
      hasEarnedGitHubStarAsk({ activeDays: 2, totalSessions: 2, linesChanged: 50, mergedPrs: 1 })
    ).toBe(true);
    expect(
      hasEarnedGitHubStarAsk({ activeDays: 2, totalSessions: 2, linesChanged: 540, mergedPrs: 0 })
    ).toBe(true);
  });

  it('blocks during setup hints, notices, sidebar promos, active drafts, and busy triage', () => {
    const base = {
      state: createGitHubStarCardState(),
      nowMs: BASE_NOW_MS,
      engagement: EARNED_HABIT,
      hasLandingHint: false,
      hasComposerNotice: false,
      hasSidebarPromo: false,
      hasActiveDraft: false,
      needsYouCount: 0,
    };

    expect(resolveGitHubStarCardBlockReason(base)).toBeNull();
    expect(resolveGitHubStarCardBlockReason({ ...base, hasLandingHint: true })).toBe(
      'setup_or_notice_active'
    );
    expect(resolveGitHubStarCardBlockReason({ ...base, hasComposerNotice: true })).toBe(
      'setup_or_notice_active'
    );
    expect(resolveGitHubStarCardBlockReason({ ...base, hasSidebarPromo: true })).toBe(
      'setup_or_notice_active'
    );
    expect(resolveGitHubStarCardBlockReason({ ...base, hasActiveDraft: true })).toBe(
      'draft_in_progress'
    );
    expect(resolveGitHubStarCardBlockReason({ ...base, needsYouCount: 3 })).toBe('workspace_busy');
  });

  it('deduplicates impressions within 12h and auto-snoozes after 3 ignored visits, retiring on cycle 2', () => {
    let state = createGitHubStarCardState();
    const first = recordGitHubStarCardImpression(state, BASE_NOW_MS);
    expect(first.windowImpressionCount).toBe(1);

    // Opening another tab 30 minutes later does not burn another impression.
    const sameAfternoon = recordGitHubStarCardImpression(first, BASE_NOW_MS + 30 * 60_000);
    expect(sameAfternoon).toBe(first);

    const second = recordGitHubStarCardImpression(
      first,
      BASE_NOW_MS + GITHUB_STAR_IMPRESSION_DEDUPE_WINDOW_MS + 1
    );
    expect(second.windowImpressionCount).toBe(2);

    const thirdAt = BASE_NOW_MS + GITHUB_STAR_IMPRESSION_DEDUPE_WINDOW_MS * 2 + 2;
    state = recordGitHubStarCardImpression(second, thirdAt);
    expect(state.windowImpressionCount).toBe(0);
    expect(state.snoozeCycleCount).toBe(1);
    expect(state.permanentlyDismissed).toBe(false);
    expect(state.snoozedUntilMs).toBe(thirdAt + GITHUB_STAR_PASSIVE_SNOOZE_MS);

    expect(
      resolveGitHubStarCardBlockReason({
        state,
        nowMs: thirdAt + DAY_MS,
        engagement: EARNED_HABIT,
        hasLandingHint: false,
        hasComposerNotice: false,
        hasSidebarPromo: false,
        hasActiveDraft: false,
        needsYouCount: 0,
      })
    ).toBe('snoozed');

    // After the 45-day snooze expires, a second ignored cycle retires the card permanently.
    const afterSnooze = state.snoozedUntilMs! + 1;
    state = recordGitHubStarCardImpression(state, afterSnooze);
    state = recordGitHubStarCardImpression(
      state,
      afterSnooze + GITHUB_STAR_IMPRESSION_DEDUPE_WINDOW_MS + 1
    );
    state = recordGitHubStarCardImpression(
      state,
      afterSnooze + GITHUB_STAR_IMPRESSION_DEDUPE_WINDOW_MS * 2 + 2
    );
    expect(state.snoozeCycleCount).toBe(2);
    expect(state.permanentlyDismissed).toBe(true);
  });

  it('snoozes 60 days on first dismiss, retires forever on second dismiss, and completes permanently on Star click', () => {
    const firstDismiss = markGitHubStarCardDismissed(createGitHubStarCardState(), BASE_NOW_MS);
    expect(firstDismiss.snoozeCycleCount).toBe(1);
    expect(firstDismiss.permanentlyDismissed).toBe(false);
    expect(firstDismiss.snoozedUntilMs).toBe(BASE_NOW_MS + GITHUB_STAR_DISMISS_COOLDOWN_MS);

    const secondDismiss = markGitHubStarCardDismissed(
      firstDismiss,
      BASE_NOW_MS + GITHUB_STAR_DISMISS_COOLDOWN_MS + 1
    );
    expect(secondDismiss.snoozeCycleCount).toBe(2);
    expect(secondDismiss.permanentlyDismissed).toBe(true);

    const starred = markGitHubStarCardClicked(createGitHubStarCardState(), BASE_NOW_MS);
    expect(starred.starredAtMs).toBe(BASE_NOW_MS);
    expect(
      resolveGitHubStarCardBlockReason({
        state: normalizeGitHubStarCardState(JSON.parse(JSON.stringify(starred))),
        nowMs: BASE_NOW_MS + 365 * DAY_MS,
        engagement: EARNED_HABIT,
        hasLandingHint: false,
        hasComposerNotice: false,
        hasSidebarPromo: false,
        hasActiveDraft: false,
        needsYouCount: 0,
      })
    ).toBe('already_starred');
  });
});

describe('GitHubStarCardHost on ChatLandingView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await initI18n('en');
    window.localStorage.clear();
    vi.mocked(openExternalUrl).mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
  });

  function buildSessionRecord(userId: string, count: number): Record<string, SessionMeta> {
    const record: Record<string, SessionMeta> = {};
    for (let i = 0; i < count; i += 1) {
      const createdAt = new Date(BASE_NOW_MS - (i % 4) * DAY_MS).toISOString();
      record[`session-session-${i}`] = {
        id: `session-${i}` as SessionMeta['id'],
        userId,
        title: `Task ${i}`,
        createdAt,
        lastMessageAt: createdAt,
        cliType: 'builtin',
        agentType: 'claude',
        status: 'idle',
      } as SessionMeta;
    }
    return record;
  }

  it('stays hidden for new users, renders outside FocusScope once earned, and persists Star / Dismiss actions', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW_MS);

    const workspaceId = 'ws-1' as WorkspaceId;
    const testPlatform = createLocalPlatformProvider({
      session: createStaticStore({
        status: 'authenticated',
        user: { id: 'user-1', name: 'Ada' },
      }),
      workspaces: createStaticStore({
        status: 'ready',
        workspaces: [{ id: workspaceId, name: 'Test', slug: 'test', role: 'owner' }],
        activeWorkspaceId: workspaceId,
      }),
    });

    const store = createStore();
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(userAtom, { id: 'user-1', name: 'Ada', email: 'ada@example.com' } as never);
    store.set(docMetaCacheReadyAtom, true);
    store.set(sidebarPromoBannerVisibleAtom, false);
    store.set(sessionMetaCacheAtom, buildSessionRecord('user-1', 1));

    const renderLanding = (promptValue = '') => {
      act(() => {
        root.render(
          <PlatformContext.Provider value={testPlatform}>
            <JotaiProvider store={store}>
              <ChatLandingView
                tone="light"
                title="Let's ship something"
                promptValue={promptValue}
                onPromptChange={() => {}}
                cornerAccessory={
                  <GitHubStarCardHost
                    tone="light"
                    hasLandingHint={false}
                    hasComposerNotice={false}
                    hasActiveDraft={promptValue.trim().length > 0}
                  />
                }
              />
            </JotaiProvider>
          </PlatformContext.Provider>
        );
      });
    };

    // Only 1 session so far -> no card.
    renderLanding();
    expect(container.querySelector('[data-testid="chat-landing-star-card"]')).toBeNull();

    // Multi-day engaged user (4 distinct days, 6 root sessions) -> card renders outside FocusScope.
    act(() => {
      store.set(sessionMetaCacheAtom, buildSessionRecord('user-1', 6));
    });
    renderLanding();

    const card = container.querySelector<HTMLElement>('[data-testid="chat-landing-star-card"]');
    expect(card).not.toBeNull();
    expect(card?.closest('[data-focus-scope]')).toBeNull();

    // Typing after mount does not yank the card away mid-thought.
    renderLanding('Refactor the worktree cleanup');
    expect(container.querySelector('[data-testid="chat-landing-star-card"]')).not.toBeNull();

    // Clicking Star opens the Lody GitHub repository and permanently retires the card.
    const cta = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-landing-star-card-cta"]'
    )!;
    act(() => {
      cta.click();
    });
    expect(openExternalUrl).toHaveBeenCalledWith(LODY_GITHUB_URL);
    expect(container.querySelector('[data-testid="chat-landing-star-card"]')).toBeNull();

    const stored = normalizeGitHubStarCardState(
      JSON.parse(window.localStorage.getItem(GITHUB_STAR_CARD_STORAGE_KEY) ?? '{}')
    );
    expect(stored.starredAtMs).toBe(BASE_NOW_MS);
    expect(GITHUB_STAR_IMPRESSION_DWELL_MS).toBeGreaterThan(0);
  });
});
