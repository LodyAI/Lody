import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider } from 'jotai';
import { ArrowUp } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import type { WorkspaceId } from '@lody/shared';
import { currentWorkspaceIdAtom } from '@/atoms';
import { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } from '@/atoms/settings';
import { ChatComposer, type ChatComposerImageItem } from '@/components/chat/chat-composer';
import { formatAttachmentMentionToken } from '@/components/mentions/mention-attachment-source';
import type { PersistedMentionRange } from '@/components/mentions/mention-persistence';
import { settingContainerClass } from '@/components/settings';
import { PluginsSettings } from '@/components/settings/plugin-inspector';
import { settingsSurface } from '@/components/settings/surface';
import {
  builtinClientCatalog,
  setBuiltinClientPluginEnabled,
  subscribeBuiltinClientPluginEnabled,
} from '@/plugins/builtins/catalog';
import { WorkspaceClientPlugins, WorkspaceClientPluginsContext, type ClientCatalogInstallation } from '@/plugins/client-host-provider';
import { RoutedSurface } from '@/plugins/shell-surfaces';
import { WorkspacePluginReads } from '@/plugins/workspace-client';
import { createWorkspacePluginRegistry } from '@/plugins/workspace-plugin-registry';
import { RoutedStory, SettingsStoryProviders } from './settings-story-shell';
import {
  AuthenticatedConvexContext,
  type AuthenticatedConvexContextValue,
} from '@/hooks/use-authenticated-convex';

const STORY_CONVEX_AUTH: AuthenticatedConvexContextValue = {
  authSessionId: 'settings-story-session',
  isAuthenticated: true,
  isLoading: false,
  isRecovering: false,
  confirmedUnauthenticated: false,
  claimAutomaticCommand: () => false,
  requestAuthRecovery: () => {},
};

const STORY_WORKSPACE_ID = 'settings-story-workspace' as WorkspaceId;
const STORY_MACHINE_ID = 'story-macbook-pro';

const styles = stylex.create({
  shell: {
    minHeight: '100vh',
    backgroundColor: colors.elevatedBackground,
    paddingBlock: space[6],
  },
  titleWrap: {
    marginBottom: space[1],
  },
  composerScene: {
    minHeight: '100vh',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    backgroundColor: colors.background,
    paddingInline: space[6],
    paddingBlock: space[8],
  },
  composerColumn: {
    width: '100%',
    maxWidth: '720px',
    marginInline: 'auto',
  },
});

function svgThumb(bgA: string, bgB: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bgA}"/><stop offset="100%" stop-color="${bgB}"/></linearGradient></defs><rect width="160" height="160" fill="url(#g)"/><rect x="24" y="34" width="112" height="76" rx="10" fill="${accent}" fill-opacity="0.28"/><circle cx="56" cy="64" r="12" fill="${accent}" fill-opacity="0.82"/><path d="M28 106 L68 74 L98 96 L118 82 L134 106 Z" fill="${accent}" fill-opacity="0.55"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function PluginsCatalogHarness() {
  const { t } = useTranslation();
  const [store] = useState(() => {
    const s = createStore();
    s.set(currentWorkspaceIdAtom, STORY_WORKSPACE_ID);
    s.set(developerModeEnabledAtom, true);
    s.set(internalExtensionsBetaEnabledAtom, true);
    return s;
  });

  const [owner] = useState(() => new WorkspaceClientPlugins(STORY_WORKSPACE_ID, 'storybook'));
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setBuiltinClientPluginEnabled(STORY_WORKSPACE_ID, 'worktrees', true);
    setBuiltinClientPluginEnabled(STORY_WORKSPACE_ID, 'aqua', true);
    setBuiltinClientPluginEnabled(STORY_WORKSPACE_ID, 'inline-attachments', true);

    const reads = new WorkspacePluginReads(STORY_WORKSPACE_ID);
    const builtins = builtinClientCatalog(STORY_WORKSPACE_ID, STORY_MACHINE_ID, (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );

    let sorbetRunning = true;
    const sorbetEntry: ClientCatalogInstallation = {
      workspaceId: STORY_WORKSPACE_ID,
      machineId: STORY_MACHINE_ID,
      sourceKey: `machine:${STORY_MACHINE_ID}`,
      pluginId: 'sorbet',
      digest: 'sorbet-digest-v1',
      enabled: true,
      dev: {
        workspaceId: STORY_WORKSPACE_ID,
        machineId: STORY_MACHINE_ID,
        owner: true,
        manifest: {
          id: 'sorbet',
          version: '0.4.2',
          title: 'Sorbet Autonomous Reviewer',
          description:
            'Runs multi-turn background code review and verification workflows on your development machine.',
          author: { name: 'Lody', official: true, url: 'https://lody.ai' },
          stage: 'beta',
          machine: 'machine.js',
        },
      },
      inspection: {
        lifecycle: 'Running',
        phase: 'running',
        registrations: ['workflow: reviewer', 'event: session.turn.completed'],
        diagnostics: [],
        logs: ['2026-12-07T23:00:00.000Z [start] Sorbet workflow ready'],
        preferences: {},
        configured: [],
      },
      registry: () => ({}) as never,
      control: async (action) => {
        if (action === 'disable') sorbetRunning = false;
        if (action === 'enable' || action === 'reload') sorbetRunning = true;
        sorbetEntry.enabled = sorbetRunning;
        const next = {
          lifecycle: sorbetRunning ? 'Running' : 'Disabled',
          phase: (sorbetRunning ? 'running' : 'disabled') as 'running' | 'disabled',
          registrations: sorbetRunning ? ['workflow: reviewer', 'event: session.turn.completed'] : [],
          diagnostics: [],
          logs: ['2026-12-07T23:00:00.000Z [start] Sorbet workflow ready'],
          preferences: {},
          configured: [],
        };
        sorbetEntry.inspection = next;
        return next;
      },
    };

    const sync = () => {
      for (const b of builtins) {
        b.enabled = true;
      }
      void owner.update([...builtins, sorbetEntry]).then(() => setReady(true));
    };
    sync();
    const unsub = subscribeBuiltinClientPluginEnabled(() => {
      void owner.update([
        ...builtinClientCatalog(STORY_WORKSPACE_ID, STORY_MACHINE_ID, (entry) =>
          createWorkspacePluginRegistry(entry, reads, owner)
        ),
        sorbetEntry,
      ]);
    });
    return () => {
      unsub();
    };
  }, [owner]);

  return (
    <SettingsStoryProviders>
      <Provider store={store}>
        <WorkspaceClientPluginsContext.Provider value={owner}>
          <div {...stylex.props(styles.shell)}>
            <div className={settingContainerClass}>
              <div {...stylex.props(styles.titleWrap)}>
                <h1 {...stylex.props(settingsSurface.pageTitle)}>
                  {t('settings.tabs.plugins', 'Plugins')}
                </h1>
              </div>
              {ready ? <PluginsSettings machineId={STORY_MACHINE_ID} /> : null}
            </div>
          </div>
        </WorkspaceClientPluginsContext.Provider>
      </Provider>
    </SettingsStoryProviders>
  );
}

const DEMO_IMAGES: ChatComposerImageItem[] = [
  {
    id: 'img-cleanshot',
    name: 'CleanShot 2026-12-06 at 11.59.33@2x.png',
    previewUrl: svgThumb('#111827', '#1f2937', '#60a5fa'),
    sizeLabel: '3.5 MB',
    source: 'restored',
    status: 'uploaded',
    progress: 100,
  },
  {
    id: 'img-office-1',
    name: 'image.png',
    previewUrl: svgThumb('#064e3b', '#0f766e', '#34d399'),
    sizeLabel: '646 KB',
    source: 'restored',
    status: 'uploaded',
    progress: 100,
  },
  {
    id: 'img-office-2',
    name: 'image.png',
    previewUrl: svgThumb('#1e3a8a', '#1d4ed8', '#93c5fd'),
    sizeLabel: '713 KB',
    source: 'restored',
    status: 'uploaded',
    progress: 100,
  },
  {
    id: 'img-corridor',
    name: 'image.png',
    previewUrl: svgThumb('#312e81', '#4c1d95', '#c4b5fd'),
    sizeLabel: '262 KB',
    source: 'restored',
    status: 'uploaded',
    progress: 100,
  },
];

function buildInitialComposerDemo(): {
  text: string;
  mentions: PersistedMentionRange[];
} {
  const tok0 = formatAttachmentMentionToken(DEMO_IMAGES[0]!.name);
  const tok1 = formatAttachmentMentionToken(DEMO_IMAGES[1]!.name);
  const tok2 = formatAttachmentMentionToken(DEMO_IMAGES[2]!.name);
  const tok3 = formatAttachmentMentionToken(DEMO_IMAGES[3]!.name);

  const prefix =
    'Lets prototype a few variants for the 404 page\n\n' +
    '1. Homepage matrix at the top could be nice, it would fall down and create 404 out of the blank spaces\n' +
    '2. I like this ';
  const mid = ', can we do something similar, but severance aesthetics? ';
  let cursor = prefix.length;
  const mentions: PersistedMentionRange[] = [];

  const pushToken = (id: string, tok: string) => {
    mentions.push({ value: id, kind: 'attachment', start: cursor, end: cursor + tok.length });
    cursor += tok.length;
  };

  let text = prefix;
  pushToken(DEMO_IMAGES[0]!.id, tok0);
  text += tok0 + mid;
  cursor += mid.length;

  pushToken(DEMO_IMAGES[1]!.id, tok1);
  text += tok1 + ' ';
  cursor += 1;

  pushToken(DEMO_IMAGES[2]!.id, tok2);
  text += tok2 + ' ';
  cursor += 1;

  pushToken(DEMO_IMAGES[3]!.id, tok3);
  text += tok3;

  return { text, mentions };
}

function InlineAttachmentsComposerHarness() {
  const initial = buildInitialComposerDemo();
  const [promptValue, setPromptValue] = useState(initial.text);
  const [images, setImages] = useState<ChatComposerImageItem[]>(DEMO_IMAGES);
  const [store] = useState(() => {
    const s = createStore();
    s.set(currentWorkspaceIdAtom, STORY_WORKSPACE_ID);
    s.set(developerModeEnabledAtom, true);
    s.set(internalExtensionsBetaEnabledAtom, true);
    return s;
  });

  const [owner] = useState(() => new WorkspaceClientPlugins(STORY_WORKSPACE_ID, 'composer-story'));
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setBuiltinClientPluginEnabled(STORY_WORKSPACE_ID, 'inline-attachments', true);
    const reads = new WorkspacePluginReads(STORY_WORKSPACE_ID);
    const entries = builtinClientCatalog(STORY_WORKSPACE_ID, STORY_MACHINE_ID, (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    void owner.update(entries).then(() => setReady(true));
  }, [owner]);

  return (
    <SettingsStoryProviders>
      <Provider store={store}>
        <WorkspaceClientPluginsContext.Provider value={owner}>
          <div {...stylex.props(styles.composerScene)}>
            <div {...stylex.props(styles.composerColumn)}>
              {ready ? (
                <ChatComposer
                  variant="landing"
                  promptValue={promptValue}
                  onPromptChange={setPromptValue}
                  persistedMentions={initial.mentions}
                  draftKey="storybook-inline-demo"
                  imageItems={images}
                  onImageRemove={(id) =>
                    setImages((prev) => prev.filter((item) => item.id !== id))
                  }
                  onAttachmentAddClick={() => {}}
                  primaryAction={
                    <Button variant="primary" size="small" shape="pill" icon aria-label="Send">
                      <ArrowUp size={16} />
                    </Button>
                  }
                  autoResize
                />
              ) : null}
            </div>
          </div>
        </WorkspaceClientPluginsContext.Provider>
      </Provider>
    </SettingsStoryProviders>
  );
}

const meta = {
  title: 'Settings/PluginsSettings',
  component: PluginsCatalogHarness,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof PluginsCatalogHarness>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Catalog: Story = {};

export const InlineAttachmentsComposer: Story = {
  render: () => <InlineAttachmentsComposerHarness />,
};

function PulseObservabilityHarness() {
  const [store] = useState(() => {
    const s = createStore();
    s.set(currentWorkspaceIdAtom, STORY_WORKSPACE_ID);
    s.set(developerModeEnabledAtom, true);
    s.set(internalExtensionsBetaEnabledAtom, true);
    return s;
  });

  const [owner] = useState(() => new WorkspaceClientPlugins(STORY_WORKSPACE_ID, 'pulse-story'));
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setBuiltinClientPluginEnabled(STORY_WORKSPACE_ID, 'pulse', true);
    const now = Date.now();
    const reads = new WorkspacePluginReads(STORY_WORKSPACE_ID);
    const rootRef = {
      workspaceId: String(STORY_WORKSPACE_ID),
      machineId: STORY_MACHINE_ID,
      sessionId: 'story-root-session',
      projectId: 'lody-core',
    } as unknown as import('@lody/plugin-sdk').SessionRef;
    const remoteRef = {
      workspaceId: String(STORY_WORKSPACE_ID),
      machineId: 'story-linux-runner',
      sessionId: 'story-remote-child',
      projectId: 'lody-core',
    } as unknown as import('@lody/plugin-sdk').SessionRef;

    reads.publish({
      projects: [
        {
          project: {
            workspaceId: String(STORY_WORKSPACE_ID),
            machineId: STORY_MACHINE_ID,
            projectId: 'lody-core',
          } as unknown as import('@lody/plugin-sdk').ProjectRef,
          name: 'LodyAI/Lody',
          repository: 'LodyAI/Lody',
        },
      ],
      agentRoles: {
        synced: true,
        items: [
          {
            roleId: 'role-architect',
            name: 'Architect',
            visibility: 'workspace',
            availability: 'ready',
          },
          {
            roleId: 'role-verifier',
            name: 'Verifier',
            visibility: 'workspace',
            availability: 'ready',
          },
        ],
      },
      machines: [
        {
          machine: {
            workspaceId: String(STORY_WORKSPACE_ID),
            machineId: STORY_MACHINE_ID,
          } as unknown as import('@lody/plugin-sdk').MachineRef,
          name: 'MacBook Pro M4',
          presence: 'online',
          agentConfigs: [],
        },
        {
          machine: {
            workspaceId: String(STORY_WORKSPACE_ID),
            machineId: 'story-linux-runner',
          } as unknown as import('@lody/plugin-sdk').MachineRef,
          name: 'Ubuntu Build VM',
          presence: 'online',
          agentConfigs: [],
        },
      ],
      sessions: [
        {
          session: rootRef,
          title: 'Plan search index rebuild and shard migration',
          status: 'waiting',
          machinePresence: 'online',
          isMine: true,
          userId: 'u-story',
          archived: false,
          createdAt: now - 110 * 60_000,
          updatedAt: now - 2 * 60_000,
          awaitingUserSince: now - 7 * 60_000,
          agentRoleId: 'role-architect',
          agentType: 'codex',
          lastModel: { modelId: 'gpt-6.1-sol', name: 'gpt-6.1-sol' },
          contextWindowUsage: { usedTokens: 182_000, maxTokens: 200_000 },
          unpublishedChanges: true,
          pullRequests: [
            { url: 'https://github.com/LodyAI/Lody/pull/2048', state: 'merged', draft: false },
            { url: 'https://github.com/LodyAI/Lody/pull/2051', state: 'open', draft: false },
          ],
        },
        {
          session: remoteRef,
          title: 'Run distributed Roost benchmark suite',
          status: 'busy',
          machinePresence: 'online',
          isMine: true,
          userId: 'u-story',
          archived: false,
          createdAt: now - 48 * 60_000,
          updatedAt: now - 15_000,
          openedBySessionId: 'story-root-session',
          openedByRootSessionId: 'story-root-session',
          agentRoleId: 'role-verifier',
          agentType: 'claude',
          lastModel: { modelId: 'opus-5.5', name: 'opus-5.5' },
          contextWindowUsage: { usedTokens: 64_000, maxTokens: 200_000 },
          pullRequests: [],
        },
      ],
      history: async (s, id) => {
        if (id !== 'sessionTurns') return null;
        if (s.session.sessionId === 'story-root-session') {
          return {
            items: [
              {
                turnId: 'turn-1',
                role: 'assistant',
                createdAt: now - 95 * 60_000,
                endedAt: now - 25 * 60_000,
                permissionWaitMs: 8 * 60_000,
                finished: true,
                stopReason: 'end_turn',
                previewText: 'Completed shard layout',
                proseMarkdown: 'Completed shard layout',
                toolCalls: [
                  {
                    toolCallId: 'tc-1',
                    toolName: 'bash',
                    acpKind: 'execute',
                    title: 'python3 scripts/verify-index.py',
                    command: 'python3 scripts/verify-index.py --shards 8',
                    status: 'completed',
                    locations: [],
                    startedAt: now - 92 * 60_000,
                    endedAt: now - 86 * 60_000,
                  },
                  {
                    toolCallId: 'tc-2',
                    toolName: 'bash',
                    acpKind: 'execute',
                    title: 'cargo test --package index-core',
                    command: 'cargo test --package index-core',
                    status: 'failed',
                    locations: [{ path: 'crates/index-core/src/lib.rs', line: 128 }],
                    startedAt: now - 82 * 60_000,
                    endedAt: now - 74 * 60_000,
                  },
                  {
                    toolCallId: 'tc-3',
                    toolName: 'compact',
                    acpKind: 'other',
                    title: 'Context compacted',
                    status: 'completed',
                    locations: [],
                    activityKind: 'context_compaction',
                    startedAt: now - 56 * 60_000,
                    endedAt: now - 56 * 60_000,
                  },
                  {
                    toolCallId: 'tc-4',
                    toolName: 'bash',
                    acpKind: 'execute',
                    title: 'pnpm check',
                    command: 'pnpm check',
                    status: 'completed',
                    locations: [],
                    startedAt: now - 40 * 60_000,
                    endedAt: now - 31 * 60_000,
                  },
                ],
                subagentRuns: [
                  {
                    runId: 'sub-audit',
                    title: 'Find inverted index edge cases',
                    status: 'completed',
                    modelId: 'sonnet-5.5',
                    startedAt: now - 70 * 60_000,
                    endedAt: now - 58 * 60_000,
                  },
                ],
              },
            ],
          };
        }
        return {
          items: [
            {
              turnId: 'turn-r1',
              role: 'assistant',
              createdAt: now - 45 * 60_000,
              endedAt: now - 10 * 60_000,
              finished: false,
              previewText: 'Running shard benchmarks',
              proseMarkdown: 'Running shard benchmarks',
              toolCalls: [
                {
                  toolCallId: 'tc-r1',
                  toolName: 'bash',
                  acpKind: 'execute',
                  title: 'cargo bench',
                  command: 'cargo bench --bench shard_scan',
                  status: 'running',
                  locations: [],
                  startedAt: now - 20 * 60_000,
                },
              ],
              subagentRuns: [],
            },
          ],
        };
      },
    });

    const entries = builtinClientCatalog(STORY_WORKSPACE_ID, STORY_MACHINE_ID, (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    void owner.update(entries).then(() => setReady(true));
  }, [owner]);

  return (
    <SettingsStoryProviders>
      <AuthenticatedConvexContext.Provider value={STORY_CONVEX_AUTH}>
        <Provider store={store}>
          <WorkspaceClientPluginsContext.Provider value={owner}>
            <RoutedStory initialPath="/lody/p/pulse/overview">
              <div style={{ height: '100vh' }}>
                {ready ? (
                  <RoutedSurface
                    workspaceId={STORY_WORKSPACE_ID}
                    pluginId="pulse"
                    kind="screen"
                    id="overview"
                    params={{ range: '7d' }}
                  />
                ) : null}
              </div>
            </RoutedStory>
          </WorkspaceClientPluginsContext.Provider>
        </Provider>
      </AuthenticatedConvexContext.Provider>
    </SettingsStoryProviders>
  );
}

export const PulseObservability: Story = {
  render: () => <PulseObservabilityHarness />,
};
