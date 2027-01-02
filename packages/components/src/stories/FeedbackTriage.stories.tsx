import { useMemo, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import {
  ClientHostProvider,
  type LodyClient,
  type MatchedToolRenderProps,
} from '@lody/plugin-sdk/client';
import type { CreateSessionRequest, MachineRef, SessionRef, WorkspaceRef } from '@lody/plugin-sdk';
import {
  applyTriageCardAction,
  DEFAULT_TRIAGE_SETTINGS,
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS,
  FEEDBACK_TRIAGE_PLUGIN_ID,
  normalizeTriageSettings,
  queryTriageDeck,
  type TriageApplyActionInput,
  type TriageCard,
  type TriageGetDeckInput,
  type TriageSettings,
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

const INITIAL_CARDS: TriageCard[] = [
  {
    sourceKey: 'github:issue:acme/studio#5612',
    sourceKind: 'github_issue',
    sourceId: '#5612',
    repo: 'acme/studio',
    url: 'https://github.com/acme/studio/issues/5612',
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
    sourceKey: 'github:pr:acme/studio#5598',
    sourceKind: 'github_pr',
    sourceId: '#5598',
    repo: 'acme/studio',
    url: 'https://github.com/acme/studio/pull/5598',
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
      'Reported by a user in the app. Current Role picker sorts strictly by display name with no local pin preference.',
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
    sourceKey: 'github:issue:acme/studio#5540',
    sourceKind: 'github_issue',
    sourceId: '#5540',
    repo: 'acme/studio',
    url: 'https://github.com/acme/studio/issues/5540',
    author: 'lin-wu',
    labels: ['plugins'],
    priority: 'p1',
    sourceCreatedAt: '2026-12-28T09:10:00Z',
    title: 'Surface plugin MCP tool schema validation errors in Plugin Inspector',
    summary: 'Dispatched to Agent for targeted diagnostic UI enhancement.',
    background: 'Helps extension authors spot malformed Zod schemas without checking CLI logs.',
    nextSteps: 'Add structured error line in inspector diagnostics.',
    status: 'dispatched',
    dispatch: {
      actionLabel: 'Review it',
      prompt: 'Take a closer look at this item.',
      sessionId: 'story-dispatched-1',
    },
    history: [],
    createdAt: Date.parse('2026-12-28T10:00:00Z'),
    updatedAt: Date.parse('2026-12-31T09:30:00Z'),
  },
];

const STORY_LODY_DATA: Readonly<Record<string, unknown[]>> = {
  machines: [
    { machine: MACHINE_REF, name: 'Mac Studio', presence: 'online', agentConfigs: [] },
  ],
  plugins: [
    {
      pluginId: FEEDBACK_TRIAGE_PLUGIN_ID,
      title: 'Feedback Triage',
      version: '0.1.1',
      enabled: true,
      state: 'running',
      machine: MACHINE_REF,
    },
  ],
  members: [
    { userId: 'u-leon', displayName: 'Leon' },
    { userId: 'u-maya', displayName: 'Maya' },
    { userId: 'u-samir', displayName: 'Samir' },
  ],
};

function FeedbackTriageStoryHarness({
  initialCards,
  surface = 'deck',
}: {
  initialCards: TriageCard[];
  surface?: 'deck' | 'settings' | 'transcript';
}) {
  const [cards, setCards] = useState<TriageCard[]>(initialCards);
  const [settings, setSettings] = useState<TriageSettings>(DEFAULT_TRIAGE_SETTINGS);

  const bindings = useMemo(
    () => ({
      useLodyQuery: (_target: unknown, descriptor: { id: string }) => ({
        status: 'ready' as const,
        data: { items: STORY_LODY_DATA[descriptor.id] ?? [] },
        refresh: () => {},
      }),
      useQuery: (_target: unknown, descriptor: { id: string }, input: unknown) => {
        if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getDeck) {
          return {
            status: 'ready' as const,
            data: queryTriageDeck(cards, (input ?? {}) as TriageGetDeckInput, settings),
            refresh: () => {},
          };
        }
        if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getSettings) {
          return { status: 'ready' as const, data: settings, refresh: () => {} };
        }
        return { status: 'loading' as const };
      },
      useMutation: (_target: unknown, descriptor: { id: string }) => ({
        pending: false,
        mutate: async (input: unknown) => {
          if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.applyCardAction) {
            const action = input as TriageApplyActionInput;
            let nextCard = cards[0];
            setCards((prev) =>
              prev.map((card) => {
                if (card.sourceKey !== action.sourceKey) return card;
                nextCard = applyTriageCardAction(card, action);
                return nextCard;
              })
            );
            return { card: nextCard };
          }
          if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.deleteCard) {
            const { sourceKey } = input as { sourceKey: string };
            setCards((prev) => prev.filter((card) => card.sourceKey !== sourceKey));
            return { deleted: true };
          }
          if (descriptor.id === FEEDBACK_TRIAGE_DESCRIPTOR_IDS.saveSettings) {
            const saved = normalizeTriageSettings(input as TriageSettings);
            setSettings(saved);
            return saved;
          }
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
    [cards, settings]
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
                    version="0.1.1"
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
  args: { initialCards: INITIAL_CARDS },
};

export const InboxZero: Story = {
  args: { initialCards: INITIAL_CARDS.filter((card) => card.status !== 'pending') },
};

export const Settings: Story = {
  args: { initialCards: INITIAL_CARDS, surface: 'settings' },
};

export const TranscriptPreview: Story = {
  args: { initialCards: INITIAL_CARDS, surface: 'transcript' },
};
