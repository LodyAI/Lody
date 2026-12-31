import { useMemo, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import { ClientHostProvider, type LodyClient } from '@lody/plugin-sdk/client';
import type { MatchedToolRenderProps } from '@lody/plugin-sdk/client';
import type { CreateSessionRequest, MachineRef, SessionRef, WorkspaceRef } from '@lody/plugin-sdk';
import {
  DEFAULT_TRIAGE_SETTINGS,
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS,
  FEEDBACK_TRIAGE_PLUGIN_ID,
  type TriageApplyActionInput,
  type TriageCard,
  type TriageGetDeckInput,
  type TriageSortBy,
} from '@lody/shared/plugins/feedback-triage';
import { InlineUpsertCardPreview } from '@/plugins/builtins/feedback-triage';
import { FeedbackTriageScreen } from '@/plugins/builtins/feedback-triage/triage-deck-screen';
import { FeedbackTriageSettingsPage } from '@/plugins/builtins/feedback-triage/triage-settings';
import { SettingsStoryProviders } from './settings-story-shell';

const STORY_WORKSPACE_ID = 'story-feedback-triage';
const STORY_MACHINE_ID = 'story-macbook-studio';
const MACHINE_REF = {
  workspaceId: STORY_WORKSPACE_ID,
  machineId: STORY_MACHINE_ID,
} as MachineRef;
const WORKSPACE_REF = { workspaceId: STORY_WORKSPACE_ID } as WorkspaceRef;

const PRIORITY_RANK: Readonly<Record<string, number>> = { p0: 0, p1: 1, p2: 2, p3: 3 };

const INITIAL_CARDS: TriageCard[] = [
  {
    sourceKey: 'github:issue:lodyai/lody#5612',
    sourceKind: 'github_issue',
    sourceId: '#5612',
    repo: 'LodyAI/Lody',
    url: 'https://github.com/LodyAI/Lody/issues/5612',
    author: 'alex-chen',
    labels: ['bug', 'session-sync', 'desktop'],
    priority: 'p0',
    sourceCreatedAt: '2026-12-31T08:15:00Z',
    title: 'Reconnect stalls when resuming an active stream after macOS sleep',
    summary:
      'After waking from lid-close sleep, the active session stays stuck on "Reconnecting" until a manual reload because the backoff timer keeps a stale AbortSignal.',
    background: [
      'Reproduced on desktop after 15+ minutes of sleep while an agent turn is mid-stream:',
      '',
      '- `SessionStreamClient` registers a single `online` listener that reuses the pre-sleep `AbortController`.',
      '- When the OS wakes, the half-open WebSocket takes ~45s to time out, and the retry loop skips the first reconnect attempt.',
    ].join('\n'),
    nextSteps: [
      '1. Reset the transport `AbortController` on `visibilitychange` / `powerMonitor.resume`.',
      '2. Add a deterministic fake-timer test covering sleep-wake reconnect with an in-flight turn.',
      '3. Verify mobile Safari wake recovery shares the same reset boundary.',
    ].join('\n'),
    suggestedAction: 'right',
    suggestedReason:
      'Reproducible P0 reconnect stall with clear root cause in transport lifecycle.',
    rawExcerpt:
      'Every morning when I open my MacBook, the running session spins on "Reconnecting..." until I press Cmd+R.',
    status: 'pending',
    createdBySessionId: 'story-analyzer-1',
    history: [],
    createdAt: Date.parse('2026-12-31T09:00:00Z'),
    updatedAt: Date.parse('2026-12-31T09:00:00Z'),
  },
  {
    sourceKey: 'github:pr:lodyai/lody#5598',
    sourceKind: 'github_pr',
    sourceId: '#5598',
    repo: 'LodyAI/Lody',
    url: 'https://github.com/LodyAI/Lody/pull/5598',
    author: 'maya-dev',
    labels: ['performance', 'composer'],
    priority: 'p1',
    sourceCreatedAt: '2026-12-30T16:40:00Z',
    title: 'Coalesce concurrent slash-command skill catalog loads on workspace switch',
    summary:
      'Deduplicates overlapping `listSkills` RPCs when users switch workspaces rapidly, cutting first `/` open latency from 420ms to 38ms.',
    background:
      'Adds a single-flight cache keyed by `(workspaceId, machineId)` and invalidates cleanly on plugin enable/disable notifications.',
    nextSteps:
      '- Review cancellation semantics when switching away mid-fetch.\n- Confirm no stale cache survives daemon restart.',
    suggestedAction: 'right',
    suggestedReason:
      'Small, focused perf win; worth a quick agent review on invalidation edge cases.',
    status: 'pending',
    history: [],
    createdAt: Date.parse('2026-12-30T18:00:00Z'),
    updatedAt: Date.parse('2026-12-30T18:00:00Z'),
  },
  {
    sourceKey: 'lody:feedback:fb_8421',
    sourceKind: 'lody_feedback',
    sourceId: 'fb_8421',
    author: 'samir',
    labels: ['ux', 'shortcuts'],
    priority: 'p2',
    sourceCreatedAt: '2026-12-29T11:20:00Z',
    title: 'Allow pinning favorite Agent Roles at the top of the new-session picker',
    summary:
      'Teams with 12+ shared Agent Roles want 2–3 pinned defaults at the top of the Role picker instead of scrolling alphabetically.',
    background:
      'Reported via `lody_feedback` MCP tool. Current Role picker sorts strictly by display name with no local pin preference.',
    nextSteps:
      '- Check whether Role pinning belongs in workspace preferences or local client storage.\n- Draft a minimal pin icon interaction on Role rows.',
    suggestedAction: 'skip',
    suggestedReason: 'Nice-to-have UX improvement; can batch with upcoming Role catalog refresh.',
    status: 'pending',
    history: [],
    createdAt: Date.parse('2026-12-29T12:00:00Z'),
    updatedAt: Date.parse('2026-12-29T12:00:00Z'),
  },
  {
    sourceKey: 'github:issue:lodyai/lody#5540',
    sourceKind: 'github_issue',
    sourceId: '#5540',
    repo: 'LodyAI/Lody',
    url: 'https://github.com/LodyAI/Lody/issues/5540',
    author: 'lin-wu',
    labels: ['plugins'],
    priority: 'p1',
    sourceCreatedAt: '2026-12-28T09:10:00Z',
    title: 'Surface plugin MCP tool schema validation errors in Plugin Inspector',
    summary: 'Dispatched to Agent for targeted diagnostic UI enhancement.',
    background: 'Helps extension authors spot malformed Zod schemas without checking CLI logs.',
    nextSteps: 'Add structured error line in inspector diagnostics.',
    status: 'dispatched',
    dispatchedActionLabel: 'Review it',
    dispatchedSessionId: 'story-dispatched-1',
    history: [],
    createdAt: Date.parse('2026-12-28T10:00:00Z'),
    updatedAt: Date.parse('2026-12-31T09:30:00Z'),
  },
];

function sortStoryCards(cards: TriageCard[], sortBy: TriageSortBy): TriageCard[] {
  const copy = [...cards];
  copy.sort((a, b) => {
    if (sortBy === 'priority') {
      const rankA = a.priority ? (PRIORITY_RANK[a.priority] ?? 9) : 9;
      const rankB = b.priority ? (PRIORITY_RANK[b.priority] ?? 9) : 9;
      if (rankA !== rankB) return rankA - rankB;
      return b.createdAt - a.createdAt;
    }
    if (sortBy === 'newest') return b.createdAt - a.createdAt;
    if (sortBy === 'oldest') return a.createdAt - b.createdAt;
    if (sortBy === 'source_newest') {
      return (
        (b.sourceCreatedAt ? Date.parse(b.sourceCreatedAt) : b.createdAt) -
        (a.sourceCreatedAt ? Date.parse(a.sourceCreatedAt) : a.createdAt)
      );
    }
    if (sortBy === 'source_oldest') {
      return (
        (a.sourceCreatedAt ? Date.parse(a.sourceCreatedAt) : a.createdAt) -
        (b.sourceCreatedAt ? Date.parse(b.sourceCreatedAt) : b.createdAt)
      );
    }
    return b.updatedAt - a.updatedAt;
  });
  return copy;
}

function FeedbackTriageStoryHarness({
  initialCards,
  surface = 'deck',
}: {
  initialCards: TriageCard[];
  surface?: 'deck' | 'settings' | 'transcript';
}) {
  const [cards, setCards] = useState<TriageCard[]>(initialCards);

  const bindings = useMemo(
    () => ({
      PluginSecretField: () => null,
      PluginConfigForm: () => null,
      SidebarRow: () => null,
      SessionRow: () => null,
      useHostCapabilities: () => ({
        platform: 'desktop' as const,
        formFactor: 'wide' as const,
        containers: {
          sidebarViews: true,
          sessionPanels: true,
          screens: true,
          projectPages: true,
        },
      }),
      usePluginConfig: () => ({ values: {}, set: async () => {} }),
      useUnstableLodySnapshot: () => ({ status: 'loading' as const }),
      useLodyCommand: () => ({ pending: false, mutate: async () => undefined as never }),
      useLodyQuery: (_target: unknown, descriptor: { id: string }) => {
        if (descriptor.id === 'machines') {
          return {
            status: 'ready' as const,
            data: {
              items: [
                {
                  machine: MACHINE_REF,
                  name: 'Mac Studio',
                  presence: 'online' as const,
                  agentConfigs: [],
                },
              ],
            },
            refresh: () => {},
          };
        }
        if (descriptor.id === 'plugins') {
          return {
            status: 'ready' as const,
            data: {
              items: [
                {
                  pluginId: FEEDBACK_TRIAGE_PLUGIN_ID,
                  title: 'Feedback Triage',
                  version: '0.1.0',
                  enabled: true,
                  state: 'running' as const,
                  machine: MACHINE_REF,
                },
              ],
            },
            refresh: () => {},
          };
        }
        if (descriptor.id === 'members') {
          return {
            status: 'ready' as const,
            data: {
              items: [
                { userId: 'u-leon', displayName: 'Leon' },
                { userId: 'u-maya', displayName: 'Maya' },
                { userId: 'u-samir', displayName: 'Samir' },
              ],
            },
            refresh: () => {},
          };
        }
        return { status: 'ready' as const, data: { items: [] }, refresh: () => {} };
      },
      useQuery: (_target: unknown, descriptor: { id: string }, input: unknown) => {
        if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getDeck) {
          const query = (input ?? {}) as TriageGetDeckInput;
          const status = query.status ?? 'pending';
          const sourceKind = query.sourceKind ?? 'all';
          const counts = {
            pending: cards.filter((c) => c.status === 'pending').length,
            skipped: cards.filter((c) => c.status === 'skipped').length,
            dispatched: cards.filter((c) => c.status === 'dispatched').length,
            archived: cards.filter((c) => c.status === 'archived').length,
            github_issue: cards.filter(
              (c) =>
                (c.status === 'pending' || c.status === 'skipped') &&
                c.sourceKind === 'github_issue'
            ).length,
            github_pr: cards.filter(
              (c) =>
                (c.status === 'pending' || c.status === 'skipped') && c.sourceKind === 'github_pr'
            ).length,
            lody_feedback: cards.filter(
              (c) =>
                (c.status === 'pending' || c.status === 'skipped') &&
                c.sourceKind === 'lody_feedback'
            ).length,
            custom: cards.filter(
              (c) => (c.status === 'pending' || c.status === 'skipped') && c.sourceKind === 'custom'
            ).length,
          };
          const filtered = cards.filter((card) => {
            if (status !== 'all' && card.status !== status) return false;
            if (sourceKind !== 'all' && card.sourceKind !== sourceKind) return false;
            if (query.assigneeUserId) {
              if (query.assigneeUserId === '__unassigned__' && card.assigneeUserId) return false;
              if (
                query.assigneeUserId !== '__unassigned__' &&
                card.assigneeUserId !== query.assigneeUserId
              ) {
                return false;
              }
            }
            return true;
          });
          const resolvedSort = query.sortBy ?? (status === 'pending' ? 'priority' : 'updated');
          return {
            status: 'ready' as const,
            data: {
              cards: sortStoryCards(filtered, resolvedSort),
              counts,
              settings: DEFAULT_TRIAGE_SETTINGS,
            },
            refresh: () => {},
          };
        }
        if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getSettings) {
          return { status: 'ready' as const, data: DEFAULT_TRIAGE_SETTINGS, refresh: () => {} };
        }
        return { status: 'loading' as const };
      },
      useMutation: (_target: unknown, descriptor: { id: string }) => ({
        pending: false,
        mutate: async (input: unknown) => {
          if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.applyCardAction) {
            const action = input as TriageApplyActionInput;
            const now = Date.now();
            let updated: TriageCard | undefined;
            setCards((prev) =>
              prev.map((card) => {
                if (card.sourceKey !== action.sourceKey) return card;
                if (action.kind === 'dispatch') {
                  updated = {
                    ...card,
                    status: 'dispatched',
                    dispatchedActionLabel: action.actionLabel,
                    dispatchedSessionId: action.sessionId,
                    updatedAt: now,
                  };
                  return updated;
                }
                if (action.kind === 'skip') {
                  updated = { ...card, status: 'skipped', skippedAt: now, updatedAt: now };
                  return updated;
                }
                if (action.kind === 'restore') {
                  updated = { ...card, status: 'pending', skippedAt: undefined, updatedAt: now };
                  return updated;
                }
                if (action.kind === 'assign') {
                  updated = {
                    ...card,
                    assigneeUserId: action.assigneeUserId || undefined,
                    assigneeName: action.assigneeUserId
                      ? (action.assigneeName ?? undefined)
                      : undefined,
                    updatedAt: now,
                  };
                  return updated;
                }
                updated = { ...card, status: 'archived', updatedAt: now };
                return updated;
              })
            );
            return { card: updated ?? cards[0] };
          }
          if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.deleteCard) {
            const { sourceKey } = input as { sourceKey: string };
            setCards((prev) => prev.filter((card) => card.sourceKey !== sourceKey));
            return { deleted: true };
          }
          if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.saveSettings) return input;
          return {};
        },
      }),
      useLody: () =>
        ({
          settings: { open: () => {} },
          screens: { open: () => {} },
          ui: {
            toast: () => {},
            confirm: async () => true,
            openExternalUrl: async () => true,
            copyToClipboard: async () => {},
          },
          sessions: {
            open: () => {},
            create: async (_target: unknown, _request: CreateSessionRequest) =>
              ({
                workspaceId: STORY_WORKSPACE_ID,
                machineId: STORY_MACHINE_ID,
                sessionId: `story-session-${Date.now()}`,
              }) as SessionRef,
          },
        }) as unknown as LodyClient,
    }),
    [cards]
  );

  return (
    <div style={{ height: '100vh', width: '100vw', overflow: 'hidden' }}>
      <SettingsStoryProviders capabilities={['githubIntegration']}>
        <ClientHostProvider value={bindings as never}>
          {surface === 'deck' ? (
            <FeedbackTriageScreen workspace={WORKSPACE_REF} params={{}} />
          ) : (
            <div style={{ height: '100%', overflowY: 'auto' }}>
              <div style={{ maxWidth: 720, margin: '0 auto', padding: 24 }}>
                {surface === 'settings' ? (
                  <FeedbackTriageSettingsPage
                    pluginId={FEEDBACK_TRIAGE_PLUGIN_ID}
                    version="0.1.0"
                    workspace={WORKSPACE_REF}
                  />
                ) : (
                  <TranscriptCards />
                )}
              </div>
            </div>
          )}
        </ClientHostProvider>
      </SettingsStoryProviders>
    </div>
  );
}

/** What an Agent's `upsert_card` call looks like in the conversation: saving, saved, duplicate. */
function TranscriptCards() {
  const [saving, added, duplicate] = INITIAL_CARDS;
  const session = {
    workspaceId: STORY_WORKSPACE_ID,
    machineId: STORY_MACHINE_ID,
    sessionId: 'story-analyzer-1',
  } as SessionRef;
  const calls = [
    { card: saving!, status: 'running', rawOutput: undefined },
    {
      card: added!,
      status: 'completed',
      rawOutput: { created: true, deduplicated: false, sourceKey: added!.sourceKey, card: added },
    },
    {
      card: duplicate!,
      status: 'completed',
      rawOutput: {
        created: false,
        deduplicated: true,
        sourceKey: duplicate!.sourceKey,
        card: duplicate,
      },
    },
  ];
  return calls.map(({ card, status, rawOutput }) => (
    <InlineUpsertCardPreview
      key={card.sourceKey}
      {...({
        session,
        call: { title: 'upsert_card', status, rawInput: card, rawOutput },
      } as unknown as MatchedToolRenderProps)}
    />
  ));
}

const meta: Meta<typeof FeedbackTriageStoryHarness> = {
  title: 'Plugins/FeedbackTriage',
  component: FeedbackTriageStoryHarness,
  parameters: {
    layout: 'fullscreen',
  },
};

export default meta;
type Story = StoryObj<typeof FeedbackTriageStoryHarness>;

export const ActiveDeck: Story = {
  args: {
    initialCards: INITIAL_CARDS,
  },
};

export const InboxZero: Story = {
  args: {
    initialCards: INITIAL_CARDS.filter((card) => card.status !== 'pending'),
  },
};

export const Settings: Story = {
  args: { initialCards: INITIAL_CARDS, surface: 'settings' },
};

export const TranscriptPreview: Story = {
  args: { initialCards: INITIAL_CARDS, surface: 'transcript' },
};
