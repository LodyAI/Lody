// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { createStaticStore, type PlatformProvider } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';

import {
  WORKSPACE_BOT_VERSION,
  formatMessageQuote,
  getSessionRoomId,
  type BotId,
  type MachineId,
  type SessionHistory,
  type SessionHistoryParsed,
  type SessionId,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { EMPTY_WORKSPACE_CATALOG } from '../src/lib/workspace-catalog-room';

let testWorkspaceBots: WorkspaceBot[] = [];
let testBotAvatars: Record<string, { v: 1; rev: string; dataUrl: string; updatedAt: number }> = {};
vi.mock('../src/hooks/use-workspace-catalog', () => {
  const getSnapshot = () => ({
    ...EMPTY_WORKSPACE_CATALOG,
    bots: testWorkspaceBots,
    loaded: true,
  });
  return {
    useWorkspaceCatalog: getSnapshot,
    useWorkspaceCatalogSelector: <T,>(selector: (snapshot: ReturnType<typeof getSnapshot>) => T) =>
      selector(getSnapshot()),
  };
});
vi.mock('../src/lib/bot-flock-rooms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/bot-flock-rooms')>();
  return {
    ...actual,
    peekBotAvatarsRoom: () => testBotAvatars,
    acquireBotAvatarsRoom: (_runtime: unknown, _listener: unknown) => ({
      snapshot: testBotAvatars,
      release: () => {},
    }),
  };
});

import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom, userAtom } from '../src/atoms';
import { setDocMetaByRoomIdAtom } from '../src/atoms/doc-meta';
import { runtimeAtom } from '../src/atoms/runtime';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { buildChatStreamItems } from '../src/components/ai-gui/build-chat-stream-items';
import {
  QuoteSourceNavigatorProvider,
  type QuoteSourceNavigationRequest,
} from '../src/components/ai-gui/quote-source-context';
import { MessageRowView, SessionChatActionContext } from '../src/components/ai-gui/view';
import { ForceDesktopLayoutProvider } from '../src/hooks/use-mobile';
import { useWorkspaceMembers } from '../src/hooks/use-workspace-members';
import { useWorkspaceSenderProfile } from '../src/hooks/use-workspace-sender-profile';
import { initI18n } from '../src/i18n';
import { createConversationViewFromHistory } from '../src/lib/conversation-view';
import {
  buildWorkspaceSenderScopeKey,
  markPersistentWorkspaceSenderCloudApi,
  writeRetainedWorkspaceMembers,
} from '../src/lib/workspace-sender-identity';
import { LocalPlatformConvexProvider } from '../src/providers/convex-provider';
import { TEST_CLOUD_PLATFORM } from './test-platform';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const sessionId = 'session-sender-identity' as SessionId;
const message = {
  id: 'message-from-maya',
  role: 'user',
  userId: 'user-maya',
  timestamp: '2026-09-08T10:30:00.000Z',
  read: true,
  status: 'applied',
  items: [{ type: 'text', text: 'Please show who sent this message.' }],
} as unknown as SessionHistoryParsed;
const user = { name: 'Maya Chen', email: 'maya.chen@example.com', image: null };

const click = async (element: Element) => {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

describe('user message sender identity', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    testWorkspaceBots = [];
    testBotAvatars = {};
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          JotaiProvider,
          null,
          createElement(
            ForceDesktopLayoutProvider,
            null,
            createElement(MessageRowView, {
              message,
              sessionId,
              user,
              showSenderIdentity: true,
            })
          )
        )
      );
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    localStorage.clear();
  });

  it('renders Markdown and clickable URLs in user message bubbles', async () => {
    const text = [
      'Read **bold text** and `src/file.ts`.',
      '',
      '- first item',
      '- second item with [docs](https://docs.example.com) and https://example.org/path.',
      'Issue #482 needs a fix.',
    ].join(String.fromCharCode(10));
    const mentionStart = text.indexOf('#482');
    const markdownMessage = {
      ...message,
      items: [
        {
          type: 'text',
          text,
          spans: [
            {
              start: mentionStart,
              end: mentionStart + '#482'.length,
              kind: 'issue',
              label: '#482',
              target: '482',
            },
          ],
        },
      ],
    } as unknown as SessionHistoryParsed;

    await act(async () => {
      root?.render(
        createElement(
          JotaiProvider,
          null,
          createElement(
            ForceDesktopLayoutProvider,
            null,
            createElement(MessageRowView, {
              message: markdownMessage,
              sessionId,
              user,
              showSenderIdentity: true,
            })
          )
        )
      );
    });

    const bubble = container?.querySelector('[data-user-message-bubble]');
    expect(bubble?.querySelector('strong')?.textContent).toBe('bold text');
    expect(bubble?.querySelector('code')?.textContent).toBe('src/file.ts');
    expect(bubble?.querySelectorAll('li')).toHaveLength(2);
    expect(bubble?.querySelectorAll('a[href^="https://"]')).toHaveLength(2);
    expect(bubble?.textContent).toContain('#482');
    expect(bubble?.textContent).not.toContain(String.fromCharCode(0xe000));
  });

  it.each(['prose', 'link destination'])(
    'keeps attachment previews and quote navigation when a chip appears in Markdown %s',
    async (placement) => {
      const attachment = '[File #1: draft.txt]';
      const snapshot = '**Important** detail from earlier';
      const quote = formatMessageQuote(snapshot);
      const reference =
        placement === 'prose' ? attachment : `[file](https://example.org/${attachment})`;
      const text = `**Review** ${reference} and ${quote}`;
      const start = text.indexOf(attachment);
      const row: SessionHistoryParsed = {
        ...message,
        items: [
          {
            type: 'text',
            text,
            spans: [
              {
                start,
                end: start + attachment.length,
                kind: 'attachment',
                label: 'draft.txt',
                target: '0',
              },
              {
                start: text.indexOf(quote),
                end: text.length,
                kind: 'message_quote',
                label: '[Important detail from earlier]',
                target: 'q-1',
                quoteVersion: 1,
              },
            ],
          },
          {
            type: 'file',
            fileId: 'file-1',
            fileName: 'draft.txt',
            mimeType: 'text/plain',
            sizeBytes: 30,
            sha256: 'a'.repeat(64),
            textPreview: true,
          },
        ],
      };
      let preview: { fileId: string; sessionId: SessionId } | undefined;
      let navigation: QuoteSourceNavigationRequest | undefined;
      await act(async () => {
        root?.render(
          <JotaiProvider>
            <ForceDesktopLayoutProvider>
              <SessionChatActionContext.Provider
                value={{
                  openFileAttachment: (file, id) => {
                    preview = { fileId: file.fileId, sessionId: id };
                    return true;
                  },
                }}
              >
                <QuoteSourceNavigatorProvider
                  navigator={(request) => {
                    navigation = request;
                    return true;
                  }}
                >
                  <MessageRowView message={row} sessionId={sessionId} user={user} />
                </QuoteSourceNavigatorProvider>
              </SessionChatActionContext.Provider>
            </ForceDesktopLayoutProvider>
          </JotaiProvider>
        );
      });

      const bubble = container!.querySelector('[data-user-message-bubble]')!;
      expect(Boolean(bubble.querySelector('strong'))).toBe(placement === 'prose');
      await click(bubble.querySelector('[data-inline-attachment-index="0"]')!);
      expect(preview).toEqual({ fileId: 'file-1', sessionId });
      await click(bubble.querySelector('[data-message-quote-chip]')!);
      expect(navigation).toEqual({ snapshot, fromMessageId: message.id });
    }
  );

  it('opens the desktop sender card from the avatar', async () => {
    const trigger = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="View profile for Maya Chen"]'
    );
    expect(trigger).toBeTruthy();
    expect(document.body.textContent).not.toContain('maya.chen@example.com');

    await click(trigger!);

    expect(document.body.textContent).toContain('Maya Chen');
    expect(document.body.textContent).toContain('maya.chen@example.com');
  });

  it('shows a Role author in a solo workspace without the human profile and exposes source model details', async () => {
    const author = {
      v: 1 as const,
      kind: 'agent' as const,
      sessionId: 'source-session',
      turnId: 'source-turn',
      name: 'Agent A',
      role: { id: 'reviewer', revision: 1, name: 'Reviewer', emoji: '🔎' },
      model: { id: 'model-a', source: 'runtime' as const },
    };
    const history = [
      { ...message, author, inputConfig: { modelId: 'model-b' } },
    ] as unknown as SessionHistory[];
    const projected = buildChatStreamItems(
      createConversationViewFromHistory({
        sessionId,
        getHistory: () => history,
        subscribe: () => () => {},
      }),
      sessionId
    ).items[0];
    if (projected?.type !== 'message') throw new Error('Expected hydrated message');
    await act(async () =>
      root?.render(
        createElement(
          JotaiProvider,
          null,
          createElement(
            ForceDesktopLayoutProvider,
            null,
            createElement(MessageRowView, {
              message: projected.message,
              sessionId,
              user,
              showSenderIdentity: false,
            })
          )
        )
      )
    );
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('Reviewer');
    expect(container?.querySelector('[data-testid="user-message-source-session-link"]')).toBeNull();
    expect(container?.textContent).toContain('🔎');
    expect(container?.querySelector('button[aria-label="View profile for Maya Chen"]')).toBeNull();
    const trigger = container?.querySelector('button[aria-label="View sender: Reviewer"]');
    expect(trigger).toBeTruthy();
    await click(trigger!);
    expect(document.body.textContent).toContain('Model: model-a');
    expect(document.body.textContent).not.toContain('maya.chen@example.com');
    expect(document.body.textContent).not.toContain('Model: model-b');
  });

  it('labels unlabeled external messages generically and uses explicit labels when provided without exposing human profiles', async () => {
    const defaultExternalMessage = {
      ...message,
      id: 'message-from-external-default',
      author: {
        v: 1 as const,
        kind: 'external' as const,
        source: 'artideck',
        artifact: 'document/design',
        eventType: 'ryugi-comments',
      },
      items: [{ type: 'text', text: 'External feedback on document/design.' }],
    } as unknown as SessionHistoryParsed;

    await act(async () =>
      root?.render(
        createElement(
          JotaiProvider,
          null,
          createElement(
            ForceDesktopLayoutProvider,
            null,
            createElement(MessageRowView, {
              message: defaultExternalMessage,
              sessionId,
              user,
              showSenderIdentity: true,
            })
          )
        )
      )
    );

    const defaultMetadata = container?.querySelector('[data-testid="user-message-metadata"]');
    expect(defaultMetadata?.textContent).toContain('External message');
    expect(defaultMetadata?.textContent).not.toContain('artideck');
    expect(container?.querySelector('button[aria-label="View profile for Maya Chen"]')).toBeNull();
    const defaultTrigger = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="View external message details"]'
    );
    expect(defaultTrigger).toBeTruthy();
    await click(defaultTrigger!);
    expect(document.body.textContent).toContain('External message');
    expect(document.body.textContent).toContain('Artifact: document/design');
    expect(document.body.textContent).not.toContain('maya.chen@example.com');
    await click(defaultTrigger!);

    const labeledExternalMessage = {
      ...message,
      id: 'message-from-artideck',
      author: {
        v: 1 as const,
        kind: 'external' as const,
        source: 'artideck',
        label: 'Artideck',
        artifact: 'document/design',
        eventType: 'ryugi-comments',
      },
      items: [{ type: 'text', text: 'Artideck feedback on document/design.' }],
    } as unknown as SessionHistoryParsed;

    await act(async () =>
      root?.render(
        createElement(
          JotaiProvider,
          null,
          createElement(
            ForceDesktopLayoutProvider,
            null,
            createElement(MessageRowView, {
              message: labeledExternalMessage,
              sessionId,
              user,
              showSenderIdentity: true,
            })
          )
        )
      )
    );

    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('From Artideck');
    expect(container?.querySelector('button[aria-label="View profile for Maya Chen"]')).toBeNull();
    const trigger = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="View external source: Artideck"]'
    );
    expect(trigger).toBeTruthy();
    await click(trigger!);
    expect(document.body.textContent).toContain('From Artideck');
    expect(document.body.textContent).toContain('Artifact: document/design');
    expect(document.body.textContent).not.toContain('maya.chen@example.com');
  });

  it('shows human-readable model names for new snapshots and safely formats legacy, custom, and gateway model IDs', async () => {
    const onNavigateSession = vi.fn();
    const providerModelId = '550e8400-e29b-41d4-a716-446655440000/codex%2Fgpt-6.2-sol';
    let caseIndex = 0;
    const renderAuthor = async (model: {
      id: string;
      name?: string;
      source: 'configured' | 'runtime';
    }) => {
      const key = `case-${++caseIndex}`;
      const delegated = {
        ...message,
        id: key,
        author: {
          v: 1 as const,
          kind: 'agent' as const,
          sessionId: 'source-session',
          turnId: `source-turn-${caseIndex}`,
          cliType: 'builtin' as const,
          agentType: 'sorbet',
          name: 'Lody Agent',
          model,
          reasoningEffort: 'medium',
        },
      } as unknown as SessionHistoryParsed;
      await act(async () =>
        root?.render(
          createElement(
            JotaiProvider,
            { key },
            createElement(
              ForceDesktopLayoutProvider,
              null,
              createElement(MessageRowView, {
                message: delegated,
                sessionId,
                user,
                showSenderIdentity: false,
                onNavigateSession,
              })
            )
          )
        )
      );
      const trigger = container?.querySelector<HTMLButtonElement>(
        'button[aria-label="View sender: Lody Agent"]'
      );
      expect(trigger).toBeTruthy();
      await click(trigger!);
    };

    await renderAuthor({
      id: providerModelId,
      name: 'GPT-6.2 Sol',
      source: 'runtime',
    });
    expect(document.body.textContent).toContain('Model: GPT-6.2 Sol');
    expect(document.body.textContent).toContain('Reasoning: medium');
    expect(document.body.textContent).not.toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(document.body.textContent).not.toContain('%2F');
    const modelSpan = Array.from(document.body.querySelectorAll('span')).find((el) =>
      el.textContent?.includes('Model: GPT-6.2 Sol')
    );
    expect(modelSpan?.getAttribute('title')).toBe(providerModelId);
    const openSourceButton = Array.from(document.body.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Open source conversation'
    );
    expect(openSourceButton).toBeTruthy();
    await click(openSourceButton!);
    expect(onNavigateSession).toHaveBeenCalledWith({ sessionId: 'source-session' });

    await renderAuthor({
      id: providerModelId,
      source: 'configured',
    });
    expect(document.body.textContent).toContain('Configured model: codex/gpt-6.2-sol');
    expect(document.body.textContent).not.toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(document.body.textContent).not.toContain('%2F');

    await renderAuthor({
      id: 'openrouter/anthropic/claude-sonnet-4',
      source: 'configured',
    });
    expect(document.body.textContent).toContain(
      'Configured model: openrouter/anthropic/claude-sonnet-4'
    );

    await renderAuthor({
      id: 'my-custom-model-100%',
      source: 'configured',
    });
    expect(document.body.textContent).toContain('Configured model: my-custom-model-100%');
  });

  it('renders an inline source conversation link in the metadata row and navigates back to the source session', async () => {
    const onNavigateSession = vi.fn();
    const store = createStore();
    const author = {
      v: 1 as const,
      kind: 'agent' as const,
      sessionId: 'source-session',
      turnId: 'source-turn',
      name: 'Agent A',
      role: { id: 'reviewer', revision: 1, name: 'Reviewer', emoji: '🔎' },
    };
    const delegatedMessage = { ...message, author } as unknown as SessionHistoryParsed;

    await act(async () =>
      root?.render(
        createElement(
          JotaiProvider,
          { store },
          createElement(
            ForceDesktopLayoutProvider,
            null,
            createElement(MessageRowView, {
              message: delegatedMessage,
              sessionId,
              user,
              showSenderIdentity: false,
              onNavigateSession,
            })
          )
        )
      )
    );

    const sourceButton = container?.querySelector<HTMLButtonElement>(
      '[data-testid="user-message-source-session-link"]'
    );
    expect(sourceButton).toBeTruthy();
    expect(sourceButton?.textContent).toBe('Open source conversation');
    expect(sourceButton?.getAttribute('aria-label')).toBe('Open source conversation');

    await click(sourceButton!);
    expect(onNavigateSession).toHaveBeenCalledTimes(1);
    expect(onNavigateSession).toHaveBeenCalledWith({ sessionId: 'source-session' });

    await act(async () => {
      store.set(setDocMetaByRoomIdAtom, getSessionRoomId('source-session' as SessionId), {
        id: 'source-session',
        title: 'Coordinate PR #789 fix',
      });
    });

    const updatedButton = container?.querySelector<HTMLButtonElement>(
      '[data-testid="user-message-source-session-link"]'
    );
    expect(updatedButton?.textContent).toBe('Coordinate PR #789 fix');
    expect(updatedButton?.getAttribute('aria-label')).toBe(
      'Open source conversation: Coordinate PR #789 fix'
    );
  });

  it('uses Bot name and avatar in the conversation while exposing underlying Agent Role and model details in the popover', async () => {
    const onNavigateSession = vi.fn();
    const store = createStore();
    const botSessionId = 'bot-source-session' as SessionId;
    const botId = 'bot:primary:ws-1:user-maya' as BotId;
    const customAvatarUrl = 'data:image/jpeg;base64,ZmFrZS1ib3QtYXZhdGFy';
    testBotAvatars = {
      [botId]: {
        v: 1,
        rev: 'rev-zelda',
        dataUrl: customAvatarUrl,
        updatedAt: 1,
      },
    };
    testWorkspaceBots = [
      {
        v: WORKSPACE_BOT_VERSION,
        id: botId,
        ownerUserId: 'user-maya',
        kind: 'primary',
        visibility: 'private',
        name: '塞尔达',
        avatarRev: 'rev-zelda',
        activeSessionId: botSessionId,
        machineId: 'machine-1' as MachineId,
        createdAt: 1,
        updatedAt: 1,
        revision: 1,
      },
    ];
    store.set(runtimeAtom, { workspaceId: 'ws-1' as WorkspaceId } as never);
    store.set(setDocMetaByRoomIdAtom, getSessionRoomId(botSessionId), {
      id: botSessionId,
      title: '塞尔达',
      bot: {
        version: 1,
        botId,
      },
    });
    const author = {
      v: 1 as const,
      kind: 'agent' as const,
      sessionId: botSessionId,
      turnId: 'bot-turn-1',
      cliType: 'builtin' as const,
      agentType: 'sorbet',
      name: 'Lody Agent',
      role: { id: 'steward', revision: 1, name: '总管', emoji: '🫡' },
      model: { id: 'gemini-4-neon', name: 'Gemini 4 Neon', source: 'runtime' as const },
      reasoningEffort: 'high',
      fastMode: true,
      planMode: false,
    };
    const botDelegatedMessage = { ...message, author } as unknown as SessionHistoryParsed;

    await act(async () =>
      root?.render(
        createElement(
          JotaiProvider,
          { store },
          createElement(
            ForceDesktopLayoutProvider,
            null,
            createElement(MessageRowView, {
              message: botDelegatedMessage,
              sessionId,
              user,
              showSenderIdentity: false,
              onNavigateSession,
            })
          )
        )
      )
    );

    const metadataText =
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent ?? '';
    expect(metadataText).toContain('塞尔达');
    expect(metadataText).not.toContain('总管');
    expect(metadataText).not.toContain('Lody Agent');
    expect(container?.textContent).not.toContain('🫡');

    const botTrigger = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="View sender: 塞尔达"][data-message-author-bot="true"]'
    );
    expect(botTrigger).toBeTruthy();
    const avatarImg = botTrigger?.querySelector<HTMLImageElement>('img');
    expect(avatarImg?.getAttribute('src')).toBe(customAvatarUrl);

    const sourceLink = container?.querySelector<HTMLButtonElement>(
      '[data-testid="user-message-source-session-link"]'
    );
    expect(sourceLink?.textContent).toBe('塞尔达');
    await click(sourceLink!);
    expect(onNavigateSession).toHaveBeenCalledWith({ sessionId: botSessionId });

    await click(botTrigger!);
    expect(document.body.textContent).toContain('塞尔达');
    expect(document.body.textContent).toContain('Role: 🫡 总管');
    expect(document.body.textContent).toContain('Agent: Lody Agent');
    expect(document.body.textContent).toContain('Model: Gemini 4 Neon');
    expect(document.body.textContent).toContain('Reasoning: high');
    expect(document.body.textContent).toContain('Fast mode: On');
    expect(document.body.textContent).toContain('Plan mode: Off');
  });

  it('keeps sender identity hidden when the workspace has one member', async () => {
    await act(async () => {
      root?.render(
        createElement(
          JotaiProvider,
          null,
          createElement(
            ForceDesktopLayoutProvider,
            null,
            createElement(MessageRowView, {
              message,
              sessionId,
              user,
              showSenderIdentity: false,
            })
          )
        )
      );
    });

    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).not.toContain('Maya Chen');
    expect(container?.querySelector('button[aria-label="View profile for Maya Chen"]')).toBeNull();
  });

  it('uses email fallback consistently in metadata when the sender account has no display name', async () => {
    await act(async () => {
      root?.render(
        createElement(
          JotaiProvider,
          null,
          createElement(
            ForceDesktopLayoutProvider,
            null,
            createElement(MessageRowView, {
              message,
              sessionId,
              user: { name: '   ', email: 'alex@example.com', image: null },
              showSenderIdentity: true,
            })
          )
        )
      );
    });

    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('alex@example.com');
    expect(
      container?.querySelector('button[aria-label="View profile for alex@example.com"]')
    ).toBeTruthy();
  });

  it('keeps multi-member sender names stable before getUserById resolves, across row remounts, and isolated per account/workspace', async () => {
    const workspaceId = 'workspace-team-alpha' as WorkspaceId;
    const otherWorkspaceId = 'workspace-team-beta' as WorkspaceId;
    let directoryRows:
      | Array<{ userId: string; name: string | null; image: string | null }>
      | undefined = [
      { userId: 'user-self', name: 'Alex Self', image: null },
      { userId: 'user-maya', name: 'Maya Chen', image: null },
    ];
    let userByIdResult:
      | { id: string; name?: string; email?: string; image?: string | null }
      | null
      | undefined = undefined;
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    const notify = () => {
      for (const listener of listeners) listener();
    };

    const makePlatform = (accountId: string, activeWsId: WorkspaceId): PlatformProvider => ({
      ...TEST_CLOUD_PLATFORM,
      identity: {
        ...TEST_CLOUD_PLATFORM.identity,
        session: createStaticStore({ status: 'authenticated', user: { id: accountId } }),
      },
      workspaces: {
        ...TEST_CLOUD_PLATFORM.workspaces,
        state: createStaticStore({
          status: 'ready',
          workspaces: [
            {
              id: activeWsId,
              name: 'Team',
              slug: activeWsId,
              role: 'member',
              contentMode: 'plaintext',
            },
          ],
          activeWorkspaceId: activeWsId,
        }),
      },
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useOptionalAuthenticatedQuery: (_op, args) => {
          const rows = useSyncExternalStore(subscribe, () => directoryRows);
          return (
            args === 'skip'
              ? { data: undefined, error: null, retry: () => {} }
              : { data: rows, error: null, retry: () => {} }
          ) as never;
        },
        useQuery: (op, args) => {
          const profile = useSyncExternalStore(subscribe, () => userByIdResult);
          if (args === 'skip' || op.name !== 'auth:getUserById') return undefined as never;
          return profile as never;
        },
      },
    });

    const platform = makePlatform('user-self', workspaceId);
    markPersistentWorkspaceSenderCloudApi(platform.cloudApi!);
    const makeStore = (accountId: string, activeWsId: WorkspaceId) => {
      const store = createStore();
      store.set(userAtom, {
        id: accountId,
        name: accountId === 'user-self' ? 'Alex Self' : 'Other User',
        email: `${accountId}@example.com`,
      } as never);
      store.set(currentWorkspaceIdAtom, activeWsId);
      store.set(currentWorkspaceSlugAtom, activeWsId);
      store.set(runtimeAtom, {
        workspaceId: activeWsId,
        workspaceSlug: activeWsId,
        accountId,
        contentMode: 'plaintext',
      } as never);
      store.set(workspaceContentModeAtom, {
        accountId,
        workspaceId: activeWsId,
        workspaceSlug: activeWsId,
        descriptor: { workspaceId: activeWsId, contentMode: 'plaintext', contentModeVersion: 1 },
      } as never);
      return store;
    };

    function ConnectedSurface({
      activeWsId,
      renderRow = true,
    }: {
      activeWsId: WorkspaceId;
      renderRow?: boolean;
    }) {
      const { isMultiMember } = useWorkspaceMembers();
      const resolvedUser = useWorkspaceSenderProfile({
        userId: message.userId,
        workspaceId: activeWsId,
      });
      return renderRow ? (
        <ForceDesktopLayoutProvider>
          <MessageRowView
            message={message}
            sessionId={sessionId}
            user={resolvedUser}
            showSenderIdentity={isMultiMember}
          />
        </ForceDesktopLayoutProvider>
      ) : (
        <output data-multi-member={String(isMultiMember)} />
      );
    }

    const authClient = {
      useActiveOrganization: () => ({ data: null, isPending: false }),
    } as never;

    const renderSurface = (
      activeStore: ReturnType<typeof createStore>,
      activeWsId: WorkspaceId,
      renderRow = true
    ) => (
      <LocalPlatformConvexProvider authClient={authClient}>
        <PlatformContext.Provider value={platform}>
          <JotaiProvider store={activeStore}>
            <ConnectedSurface activeWsId={activeWsId} renderRow={renderRow} />
          </JotaiProvider>
        </PlatformContext.Provider>
      </LocalPlatformConvexProvider>
    );

    const store = makeStore('user-self', workspaceId);

    await act(async () => {
      root?.render(renderSurface(store, workspaceId));
    });
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('Maya Chen');

    await act(async () => {
      userByIdResult = {
        id: 'user-maya',
        name: 'Maya Chen',
        email: 'maya.chen@example.com',
        image: null,
      };
      notify();
    });
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('Maya Chen');

    await act(async () => {
      directoryRows = undefined;
      userByIdResult = undefined;
      root?.render(renderSurface(store, workspaceId, false));
    });
    expect(container?.querySelector('output')?.getAttribute('data-multi-member')).toBe('true');

    await act(async () => {
      root?.render(renderSurface(store, workspaceId));
    });
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('Maya Chen');
    const trigger = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="View profile for Maya Chen"]'
    );
    expect(trigger).toBeTruthy();
    await click(trigger!);
    expect(document.body.textContent).toContain('maya.chen@example.com');

    const reloadedPlatform = makePlatform('user-self', workspaceId);
    markPersistentWorkspaceSenderCloudApi(reloadedPlatform.cloudApi!);
    await act(async () => {
      root?.render(
        <LocalPlatformConvexProvider authClient={authClient}>
          <PlatformContext.Provider value={reloadedPlatform}>
            <JotaiProvider store={store}>
              <ConnectedSurface activeWsId={workspaceId} />
            </JotaiProvider>
          </PlatformContext.Provider>
        </LocalPlatformConvexProvider>
      );
    });
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).toContain('Maya Chen');

    await act(async () => {
      userByIdResult = null;
      notify();
    });
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).not.toContain('Maya Chen');

    const otherStore = makeStore('user-other', otherWorkspaceId);
    await act(async () => {
      root?.render(renderSurface(otherStore, otherWorkspaceId));
    });
    expect(
      container?.querySelector('[data-testid="user-message-metadata"]')?.textContent
    ).not.toContain('Maya Chen');
  });

  it('resolves E2EE sender profiles from the workspace directory without calling legacy auth:getUserById', async () => {
    const workspaceId = 'ws-e2ee-sender' as WorkspaceId;
    const store = createStore();
    store.set(userAtom, { id: 'user-self', name: 'Self', email: 'self@example.com', image: null });
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(workspaceContentModeAtom, {
      accountId: 'user-self',
      workspaceId,
      workspaceSlug: 'e2ee-ws',
      descriptor: {
        workspaceId,
        contentMode: 'e2ee',
        activation: 'control-only',
        contentModeVersion: 1,
        genesisHash: 'cd'.repeat(32),
        cryptoOrgId: 'cd'.repeat(32),
      },
    });
    const legacyCalls: string[] = [];
    const platform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        useQuery: (op, args) => {
          if (args !== 'skip' && op.name === 'auth:getUserById') {
            legacyCalls.push(op.name);
            return null as never;
          }
          return undefined as never;
        },
        useMutation: () => async () => {
          throw new Error('unused');
        },
        useAction: () => async () => {
          throw new Error('unused');
        },
      },
    };
    const scopeKey = buildWorkspaceSenderScopeKey('user-self', workspaceId)!;
    writeRetainedWorkspaceMembers(platform.cloudApi, scopeKey, [
      { userId: 'user-teammate', name: 'E2EE Teammate', image: null, role: 'member' },
    ]);

    function Probe() {
      const profile = useWorkspaceSenderProfile({ userId: 'user-teammate', workspaceId });
      return <output data-testid="e2ee-sender-name">{profile?.name ?? 'missing'}</output>;
    }

    await act(async () => {
      root?.render(
        <PlatformContext.Provider value={platform}>
          <JotaiProvider store={store}>
            <Probe />
          </JotaiProvider>
        </PlatformContext.Provider>
      );
    });
    expect(legacyCalls).toEqual([]);
    expect(container?.querySelector('[data-testid="e2ee-sender-name"]')?.textContent).toBe(
      'E2EE Teammate'
    );
  });
});
