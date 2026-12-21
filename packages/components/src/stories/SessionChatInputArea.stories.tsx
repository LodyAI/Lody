import * as stylex from '@stylexjs/stylex';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useRouter,
} from '@tanstack/react-router';
import { ChatLandingView } from '@/components/chat/chat-landing-view';
import {
  getSessionCreationNavigation,
  useComposerNavigationFocus,
} from '@/components/chat/submission/use-composer-navigation-focus';
import { useIsMobile } from '@/hooks/use-mobile';
import { useTheme } from '@/theme-provider';
import { isNativeAppShell } from '@/lib/native-platform';
import type { Meta, StoryObj } from '@storybook/react';
import { Provider, createStore } from 'jotai';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type {
  AgentConfigId,
  MachineId,
  MachineViewMeta,
  MessageQueueItem,
  SessionId,
  SessionInputBlock,
  SessionMeta,
  WorkspaceId,
} from '@lody/shared';

import { currentWorkspaceIdAtom } from '@/atoms';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { authTokenAtom } from '@/atoms/runtime';
import {
  SessionChatInputArea,
  type SessionChatInputAreaHandle,
  type SessionChatInputAreaProps,
} from '@/components/sessions/session-chat-input-area';
import { MessageQueueDisplay } from '@/components/sessions/message-queue';
const migrationStyles = stylex.create({
  conversationCard: {
    marginInline: 'auto',
    maxWidth: 'var(--container-4xl, 56rem)',
    overflow: 'hidden',
    borderRadius: '28px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 70%, transparent)',
    backgroundColor: 'hsl(var(--card) / 1)',
    boxShadow: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
  },
});

const storyLayout = stylex.create({
  frame: {
    'min-height': '100vh',
    'background-color': 'hsl(var(--background) / 1)',
    'padding-inline': 'calc(var(--spacing) * 6)',
    'padding-block': 'calc(var(--spacing) * 10)',
  },
  frame2: {
    height: '20rem',
    'background-color': 'color-mix(in oklab, hsl(var(--muted) / 1) 20%, transparent)',
  },
});

const STORY_WORKSPACE_ID = 'workspace-storybook' as WorkspaceId;
const STORY_MACHINE_ID = 'machine-storybook' as MachineId;
const STORY_AGENT_CONFIG_ID = 'agent-storybook' as AgentConfigId;
const STORY_SESSION_ID = 'session-storybook' as SessionId;
const STORY_AUTH_TOKEN = 'storybook-token';

const storyPlatform = createLocalPlatformProvider({
  session: createStaticStore({
    status: 'authenticated',
    user: { id: 'user-storybook', name: 'Storybook user' },
  }),
  workspaces: createStaticStore({
    status: 'ready',
    workspaces: [{ id: STORY_WORKSPACE_ID, name: 'Storybook', slug: 'storybook', role: 'owner' }],
    activeWorkspaceId: STORY_WORKSPACE_ID,
  }),
});

const storyMachineViewMeta: MachineViewMeta = {
  id: STORY_MACHINE_ID,
  name: 'Storybook Machine',
  os: 'macOS',
  cliVersion: '1.0.0',
  sessions: [STORY_SESSION_ID],
  raceLimits: {},
};

type StoryShellProps = {
  isAgentBusy: boolean;
  isDark?: boolean;
  initialInputText?: string;
  showFreeTurnLimitNotice?: boolean;
  onSendMessage?: SessionChatInputAreaProps['onSendMessage'];
  disableImageUpload?: boolean;
  isArchived?: boolean;
  claimNavigationFocus?: () => boolean;
  isExternalHistoryRefreshing?: boolean;
};

function createStoryStore() {
  const store = createStore();
  store.set(currentWorkspaceIdAtom, STORY_WORKSPACE_ID);
  store.set(authTokenAtom, STORY_AUTH_TOKEN);
  store.set(machineMetaCacheAtom, {
    [STORY_MACHINE_ID]: storyMachineViewMeta,
  });
  return store;
}

function StoryShell({
  isAgentBusy,
  isDark = true,
  initialInputText = '',
  showFreeTurnLimitNotice = false,
  onSendMessage = async () => true,
  claimNavigationFocus,
  disableImageUpload = true,
  isExternalHistoryRefreshing = false,
  isArchived = false,
}: StoryShellProps) {
  const store = useMemo(() => createStoryStore(), []);
  const session = useMemo<SessionMeta>(
    () => ({
      id: isAgentBusy
        ? ('session-storybook-running' as SessionId)
        : ('session-storybook-idle' as SessionId),
      machineId: STORY_MACHINE_ID,
      createdAt: '2026-04-10T00:00:00.000Z',
      title: isAgentBusy ? 'Running Session' : 'Idle Session',
      userId: 'user-storybook',
      status: isAgentBusy ? { type: 'running' } : { type: 'idle' },
      cliType: 'builtin',
      agentType: 'codex',
      isArchived,
      agentConfigId: STORY_AGENT_CONFIG_ID,
      repoFullName: 'loro-dev/lody',
      project: {
        kind: 'github',
        repoFullName: 'loro-dev/lody',
        branch: 'fix/vscode-theme-adaptation',
      },
      baseBranch: 'main',
    }),
    [isAgentBusy, isArchived]
  );

  return (
    <PlatformContext.Provider value={storyPlatform}>
      <Provider store={store}>
        <div {...stylex.props(storyLayout.frame)}>
          <div {...stylex.props(migrationStyles.conversationCard)}>
            <div {...stylex.props(storyLayout.frame2)} />
            <SessionChatInputArea
              session={session}
              claimNavigationFocus={claimNavigationFocus}
              sessionLocalProjectRootPath={null}
              isMachineRemoved={false}
              isAgentBusy={isAgentBusy}
              canStopAgent={isAgentBusy}
              isDark={isDark}
              isEmptyConversation={false}
              selectedModeId={null}
              selectedModelId={null}
              modeOptions={[]}
              modelOptions={[]}
              availableCommands={[]}
              freeTurnLimitNotice={
                showFreeTurnLimitNotice
                  ? {
                      current: 25,
                      limit: 30,
                      onUpgrade: () => {},
                    }
                  : null
              }
              onModeChange={() => {}}
              onModelChange={() => {}}
              onSendMessage={onSendMessage}
              onStop={() => {}}
              onRestoreSession={() => {}}
              onRemoveQueueItem={async () => {}}
              initialInputText={initialInputText}
              disableImageUpload={disableImageUpload}
              isExternalHistoryRefreshing={isExternalHistoryRefreshing}
              externalHistorySyncLabel={
                isExternalHistoryRefreshing ? 'Refreshing external history' : undefined
              }
            />
          </div>
        </div>
      </Provider>
    </PlatformContext.Provider>
  );
}

const meta = {
  title: 'Sessions/SessionChatInputArea',
  component: StoryShell,
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
  args: {
    isAgentBusy: false,
    initialInputText: '',
    showFreeTurnLimitNotice: false,
  },
} satisfies Meta<typeof StoryShell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IdleDark: Story = {
  globals: {
    theme: 'dark',
  },
};

export const ExternalHistoryRefreshing: Story = {
  args: { initialInputText: 'Preserved history draft.', isExternalHistoryRefreshing: true },
};

export const RunningDark: Story = {
  args: {
    isAgentBusy: true,
  },
  globals: {
    theme: 'dark',
  },
};

export const DraftDark: Story = {
  args: {
    initialInputText: 'Audit the theme token mapping for the current session input controls.',
  },
  globals: {
    theme: 'dark',
  },
};

export const FreeTurnLimitNoticeDark: Story = {
  args: {
    showFreeTurnLimitNotice: true,
  },
  globals: {
    theme: 'dark',
  },
};

// Explicit acceptance signal lets browser tests exercise the real pending commit
// without network, elapsed-time assumptions, or a fake composer.
export const DeferredSubmission: Story = {
  args: {
    onSendMessage: () =>
      new Promise<boolean>((resolve) => {
        window.addEventListener(
          'storybook:submission-result',
          (event) => {
            resolve((event as CustomEvent<boolean>).detail);
          },
          { once: true }
        );
      }),
  },
};

function ThemeAwareStoryShell(props: StoryShellProps) {
  const { resolvedTheme } = useTheme();
  return <StoryShell {...props} isDark={resolvedTheme === 'dark'} />;
}

export const PrimaryActionIdle: Story = { render: (args) => <ThemeAwareStoryShell {...args} /> };
export const PrimaryActionRunning: Story = {
  args: RunningDark.args,
  render: (args) => <ThemeAwareStoryShell {...args} />,
};
export const PrimaryActionDraft: Story = {
  args: DraftDark.args,
  render: (args) => <ThemeAwareStoryShell {...args} />,
};
export const PrimaryActionExternalRefresh: Story = {
  args: ExternalHistoryRefreshing.args,
  render: (args) => <ThemeAwareStoryShell {...args} />,
};
export const PrimaryActionPending: Story = {
  args: DeferredSubmission.args,
  render: (args) => <ThemeAwareStoryShell {...args} />,
};

function NavigationLanding() {
  const router = useRouter();
  const isMobile = useIsMobile();
  const [prompt, setPrompt] = useState('');
  const navigate = () => {
    void router.navigate(
      getSessionCreationNavigation(
        'storybook',
        'session-storybook-idle',
        isMobile || isNativeAppShell()
      )
    );
  };
  return (
    <>
      <ChatLandingView
        tone="light"
        title="New chat"
        isMobile={isMobile}
        promptValue={prompt}
        onPromptChange={setPrompt}
        onSubmit={navigate}
        submitLabel="Send"
        errorLabels={{ tryAgain: 'Retry' }}
        onPromptKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            navigate();
          }
        }}
      />
      <button onClick={() => router.history.back()}>Back to session</button>
    </>
  );
}

function NavigationSession() {
  const router = useRouter();
  const claimNavigationFocus = useComposerNavigationFocus('session-storybook-idle');
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const markReady = () => setReady(true);
    window.addEventListener('storybook:composer-ready', markReady);
    return () => window.removeEventListener('storybook:composer-ready', markReady);
  }, []);
  return (
    <>
      <button onClick={() => void router.navigate({ to: '/' })}>Leave session</button>
      {ready ? (
        <StoryShell isAgentBusy={false} claimNavigationFocus={claimNavigationFocus} />
      ) : (
        <p>Preparing session</p>
      )}
    </>
  );
}

function NavigationStory() {
  const router = useMemo(() => {
    const rootRoute = createRootRoute({ component: Outlet });
    const landingRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/',
      component: NavigationLanding,
    });
    const sessionRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/$workspaceName/sessions/$sessionId',
      component: NavigationSession,
    });
    return createRouter({
      routeTree: rootRoute.addChildren([landingRoute, sessionRoute]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
  }, []);
  return (
    <PlatformContext.Provider value={storyPlatform}>
      <RouterProvider router={router} />
    </PlatformContext.Provider>
  );
}

export const LandingNavigation: Story = { render: () => <NavigationStory /> };

export const UploadingAttachments: Story = {
  args: {
    disableImageUpload: false,
    onSendMessage: async (blocks, _role, options) => {
      window.dispatchEvent(
        new CustomEvent('storybook:attachments-submitted', { detail: { blocks, options } })
      );
      return true;
    },
  },
};

export const UploadingAttachmentsPendingAcceptance: Story = {
  args: {
    disableImageUpload: false,
    onSendMessage: (blocks, _role, options) =>
      new Promise<boolean>((resolve) => {
        window.addEventListener('storybook:accept-attachments', () => resolve(true), {
          once: true,
        });
        window.dispatchEvent(
          new CustomEvent('storybook:attachments-submitted', { detail: { blocks, options } })
        );
      }),
  },
};

export const Archived: Story = {
  args: { isArchived: true },
};

const QUEUE_EDIT_MODELS = [
  { value: 'sonnet', label: 'Sonnet 4.5' },
  { value: 'opus', label: 'Opus 4.5' },
];
const QUEUE_EDIT_MODES = [
  { value: 'default', label: 'Default' },
  { value: 'plan', label: 'Plan' },
];

function queueEditItems(): MessageQueueItem[] {
  const tasks = [
    'Run the full test suite after the refactor lands',
    'Refactor the message queue to support priority ordering and cancellation tokens',
    'Write release notes for the queue changes',
  ];
  return tasks.map((task, index) => ({
    $cid: `edit-cid-${index}`,
    task,
    userId: 'user-storybook',
    userName: 'Storybook user',
    userTurnId: `edit-turn-${index}`,
    timestamp: '2026-11-27T09:00:00.000Z',
    acpSessionConfig: {
      prompt: task,
      cliType: 'builtin',
      agentType: 'codex',
      modelId: index === 1 ? 'opus' : 'sonnet',
      modeId: index === 1 ? 'plan' : 'default',
    },
  })) as unknown as MessageQueueItem[];
}

/**
 * The real queue on the real composer. Editing moves the row's text into the
 * composer, which turns Send into Save and adds Cancel; the row stays in place,
 * dimmed, until the edit is saved or cancelled (Esc).
 */
function QueueEditShell({ startEditing }: { startEditing: boolean }) {
  const store = useMemo(() => createStoryStore(), []);
  const isMobile = useIsMobile();
  const { resolvedTheme } = useTheme();
  const [items, setItems] = useState(queueEditItems);
  const [editing, setEditing] = useState<{
    cid: string;
    kept: SessionInputBlock[];
    /** The Session's own selection, back once the edit ends. */
    restore: { modelId: string; modeId: string };
  } | null>(null);
  const [modelId, setModelId] = useState('sonnet');
  const [modeId, setModeId] = useState('default');
  const composerRef = useRef<SessionChatInputAreaHandle>(null);
  const session = useMemo<SessionMeta>(
    () => ({
      id: 'session-storybook-queue-edit' as SessionId,
      machineId: STORY_MACHINE_ID,
      createdAt: '2026-04-10T00:00:00.000Z',
      title: 'Queue edit',
      userId: 'user-storybook',
      status: { type: 'running' },
      cliType: 'builtin',
      agentType: 'codex',
      agentConfigId: STORY_AGENT_CONFIG_ID,
    }),
    []
  );
  const begin = (item: MessageQueueItem) => {
    const config = item.acpSessionConfig;
    setEditing({ cid: item.$cid, kept: [], restore: { modelId, modeId } });
    setModelId(config?.modelId ?? 'sonnet');
    setModeId(config?.modeId ?? 'default');
    composerRef.current?.beginQueueEdit(config?.prompt ?? item.task);
  };
  const started = useRef(false);
  useEffect(() => {
    if (!startEditing || started.current) return;
    started.current = true;
    begin(items[1]!);
  });
  const position = editing ? items.findIndex((item) => item.$cid === editing.cid) + 1 : 0;
  return (
    <PlatformContext.Provider value={storyPlatform}>
      <Provider store={store}>
        <div {...stylex.props(storyLayout.frame)}>
          <div {...stylex.props(migrationStyles.conversationCard)}>
            <div {...stylex.props(storyLayout.frame2)} />
            <div style={{ marginInline: 12 }}>
              <MessageQueueDisplay
                sessionId={session.id}
                items={items}
                editingCid={editing?.cid ?? null}
                onEditStart={begin}
                onFocusEdit={() => composerRef.current?.focusInput()}
                onRemove={(cid) => setItems((rows) => rows.filter((row) => row.$cid !== cid))}
                onReorder={() => {}}
                onSteer={() => {}}
                showSteerAction
                roomy={isMobile}
                footerPosition={isMobile ? 'inline' : 'below'}
              />
            </div>
            <SessionChatInputArea
              ref={composerRef}
              session={session}
              queueEdit={
                editing
                  ? {
                      position,
                      cid: editing.cid,
                      keptBlocks: editing.kept,
                      onRemoveKeptBlock: (index) =>
                        setEditing((current) =>
                          current
                            ? { ...current, kept: current.kept.filter((_, i) => i !== index) }
                            : current
                        ),
                    }
                  : null
              }
              onQueueEditDelete={async () => {
                if (!editing) return;
                setItems((rows) => rows.filter((row) => row.$cid !== editing.cid));
                setModelId(editing.restore.modelId);
                setModeId(editing.restore.modeId);
                setEditing(null);
                composerRef.current?.finishQueueEdit('restore');
              }}
              onQueueEditCancel={() => {
                if (editing) {
                  setModelId(editing.restore.modelId);
                  setModeId(editing.restore.modeId);
                }
                setEditing(null);
              }}
              sessionLocalProjectRootPath={null}
              isMachineRemoved={false}
              isAgentBusy
              canStopAgent
              isDark={resolvedTheme === 'dark'}
              isEmptyConversation={false}
              selectedModeId={modeId}
              selectedModelId={modelId}
              modeOptions={QUEUE_EDIT_MODES}
              modelOptions={QUEUE_EDIT_MODELS}
              availableCommands={[]}
              onModeChange={setModeId}
              onModelChange={setModelId}
              onSendMessage={async (blocks) => {
                if (!editing) return true;
                const text = blocks
                  .flatMap((block) => (block.type === 'text' ? [block.text] : []))
                  .join('\n');
                setItems((rows) =>
                  rows.map((row) =>
                    row.$cid === editing.cid
                      ? {
                          ...row,
                          task: text,
                          acpSessionConfig: {
                            ...row.acpSessionConfig!,
                            prompt: text,
                            modelId,
                            modeId,
                          },
                        }
                      : row
                  )
                );
                setModelId(editing.restore.modelId);
                setModeId(editing.restore.modeId);
                setEditing(null);
                return true;
              }}
              onStop={() => {}}
              onRemoveQueueItem={async () => {}}
              initialInputText="My unsent draft stays safe while I edit."
              disableImageUpload
            />
          </div>
        </div>
      </Provider>
    </PlatformContext.Provider>
  );
}

export const QueueEditIdle: Story = { render: () => <QueueEditShell startEditing={false} /> };
export const QueueEditInProgress: Story = { render: () => <QueueEditShell startEditing /> };
