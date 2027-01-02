import { ScheduleRepository } from '@lody/shared/schedule-repository';
// @vitest-environment jsdom
import { clientPluginEvents } from '../src/plugins/client-events';
import { LoroDoc } from 'loro-crdt';
import { type MachineMeta, type ScheduleRepositoryPort } from '@lody/shared';
import { userAtom } from '../src/atoms';

import {
  act,
  Fragment,
  cloneElement,
  createElement,
  createRef,
  useLayoutEffect,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import { getDefaultStore } from 'jotai';
import { createSessionSendResources } from '../src/lib/session-send-resources';
import { readAgentStartDefaults } from '../src/lib/local-storage-cache';
import { selectedMessageMarkdown } from '../src/components/ai-gui/message-quote-markdown';
import { authTokenAtom, runtimeAtom } from '../src/atoms/runtime';
import { localProbeResultAtom } from '../src/atoms/local-probe';
import {
  canUseElectronLocalFileSend,
  sendSessionFileToLocalRuntime,
} from '../src/lib/electron-session-file-sender';
import { currentWorkspaceIdAtom, setWorkspaceContextAtom } from '../src/atoms/workspace-context';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { computeSha256Hex, uploadSessionFile } from '../src/lib/session-file-upload';
import { uploadSessionImage } from '../src/lib/session-image-upload';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentRole,
  AgentRoleId,
  McpServerId,
  SessionMeta,
  SessionHistory,
  SessionInputBlock,
  WorkspaceMcpServerMeta,
} from '@lody/shared';

const scheduleMachine = vi.hoisted(() => ({ value: null as MachineMeta | null }));
vi.mock('../src/hooks/use-resolved-machine-meta', () => ({
  useResolvedMachineMeta: () => ({ machine: scheduleMachine.value, machineFlockRows: {} }),
}));

const sessionAgentRoleState = vi.hoisted(() => ({
  control: {
    items: [],
    selectedRoleId: null,
    onSelect: () => undefined,
  } as {
    items: Array<{ role: AgentRole; availability: { kind: 'available' } }>;
    selectedRoleId: AgentRoleId | null;
    onSelect: (roleId: AgentRoleId | null) => void;
  },
}));

vi.mock('@/lib/posthog-context', () => ({ usePostHog: () => null }));
vi.mock('../src/lib/electron-session-file-sender', () => ({
  canUseElectronLocalFileSend: vi.fn(() => false),
  sendSessionFileToLocalRuntime: vi.fn(async () => null),
}));
vi.mock('../src/lib/session-file-upload', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  computeSha256Hex: vi.fn(),
  computeTextPreviewable: vi.fn(async () => true),
  uploadSessionFile: vi.fn(),
}));
vi.mock('../src/lib/session-image-upload', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  uploadSessionImage: vi.fn(),
}));
vi.mock('../src/components/sessions/pending-image-markup-dialog', async () => {
  const { createElement: renderElement } = await import('react');
  return {
    PendingImageMarkupDialog: ({
      file,
      onAdd,
      onClose,
    }: {
      file: File;
      onAdd: (selection: import('../src/lib/document-selection').DocumentSelection) => boolean;
      onClose: () => void;
    }) =>
      renderElement(
        'div',
        {},
        renderElement(
          'button',
          {
            onClick: () =>
              onAdd({
                path: file.name,
                location: 'Image',
                comment: 'Fix the header',
                image: new File(['marked-pixels'], 'screenshot-selection.png', {
                  type: 'image/png',
                }),
              }),
          },
          'Apply image markup'
        ),
        renderElement('button', { onClick: onClose }, 'Cancel image markup')
      ),
  };
});

vi.mock('../src/components/mentions/mention-session-source', async (importOriginal) => ({
  ...(await importOriginal()),
  useSessionMentionItems: () => [],
}));

// Agent Roles read the visible-machine index, which needs the authenticated
// Convex context; the same reason the session source above is stubbed.
vi.mock('../src/components/mentions/mention-agent-role-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRoleMentionItems: () => [],
}));

vi.mock('../src/components/sessions/desktop-run-config-menu', async () => {
  const React = await import('react');
  return {
    DesktopPermissionModeButton: () =>
      React.createElement('div', { 'data-testid': 'desktop-permission-mode-button' }),
    DesktopRunConfigMenu: () => null,
  };
});
vi.mock('../src/hooks/use-session-agent-role', () => ({
  useSessionAgentRole: () => sessionAgentRoleState.control,
}));
vi.mock('../src/components/mobile/mobile-session-run-config', () => ({
  MobileSessionRunConfig: () => null,
}));
vi.mock('../src/components/sessions/session-usage-popover', () => ({
  SessionUsagePopover: () => null,
}));
vi.mock('../src/hooks/use-code-collab-requested-role', () => ({
  useCodeCollabRequestedRole: () => null,
}));
vi.mock('../src/hooks/use-code-collab-session-file-provider', () => ({
  useCodeCollabSessionFileProvider: () => ({
    status: 'idle',
    provider: null,
    message: null,
  }),
}));

import {
  SessionChatInputArea,
  clearSessionChatInputDrafts,
  evictSessionChatInputMemoryDraftsForTest,
  setSessionChatInputTextDraft,
  type SessionChatInputAreaHandle,
  type SessionChatInputAreaProps,
} from '../src/components/sessions/session-chat-input-area';
import { initI18n } from '../src/i18n';
import { PASTED_TEXT_FILE_MIN_CHAR_COUNT } from '../src/lib/pasted-text-draft';
import { queueTask } from '../src/components/sessions/message-queue/queue-task';
import { toast } from '@/lib/toast';
import { formatMessageQuote, getSessionRoomId } from '@lody/shared';
import { conversationQuoteDraftKey } from '../src/lib/conversation-quote-draft';
import { composerIn, type ComposerTestHandle } from './composer-test-utils';
import { createConversationViewFromHistory } from '../src/lib/conversation-view/create-conversation-view-from-history';
import type { ConversationView } from '../src/lib/conversation-view/types';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function deferredBoolean() {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function ScopeSwitchOnCommit({
  child,
  retire,
}: {
  child: ReactElement<SessionChatInputAreaProps>;
  retire: boolean;
}) {
  const [retired, setRetired] = useState(false);
  useLayoutEffect(() => {
    if (retire) setRetired(true);
  }, [retire]);
  return retired
    ? cloneElement(child, {
        session: { ...child.props.session, id: `${child.props.session.id}-retired` as never },
      })
    : child;
}

describe('SessionChatInputArea submission feedback', () => {
  let resources: ReturnType<typeof createSessionSendResources>;
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(async () => {
    scheduleMachine.value = null;
    resources = createSessionSendResources({
      acquire: async () => {
        throw new Error('Unexpected store borrow');
      },
      releaseRef: () => {},
    });
    getDefaultStore().set(runtimeAtom, {
      workspaceId: 'workspace-upload',
      sendResources: resources,
    } as never);
    vi.mocked(uploadSessionImage).mockReset();
    vi.mocked(computeSha256Hex).mockReset();
    vi.mocked(uploadSessionFile).mockReset();
    vi.mocked(canUseElectronLocalFileSend).mockReturnValue(false);
    vi.mocked(sendSessionFileToLocalRuntime).mockReset();
    sessionAgentRoleState.control = {
      items: [],
      selectedRoleId: null,
      onSelect: () => undefined,
    };
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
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

  const renderPermissionModeCase = async (runConfig: AgentRole['runConfig']) => {
    const selectedRoleId = 'role-1' as AgentRoleId;
    sessionAgentRoleState.control = {
      items: [
        {
          role: {
            v: 1,
            id: selectedRoleId,
            revision: 1,
            name: 'Reviewer',
            visibility: 'private',
            ownerUserId: 'user-1',
            machineId: 'machine-1',
            agentConfigId: 'agent-1',
            runConfig,
            createdAt: 1,
            updatedAt: 1,
          } as AgentRole,
          availability: { kind: 'available' },
        },
      ],
      selectedRoleId,
      onSelect: () => undefined,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(SessionChatInputArea, {
          session: {
            id: 'session-role-permission',
            userId: 'user-1',
            machineId: 'machine-1',
            agentConfigId: 'agent-1',
            cliType: 'builtin',
            agentType: 'codex',
            status: { type: 'idle' },
            isArchived: false,
            createdAt: '2026-08-26T00:00:00.000Z',
          } as SessionMeta,
          sessionLocalProjectRootPath: null,
          isMachineRemoved: false,
          isAgentBusy: false,
          isDark: false,
          isEmptyConversation: false,
          selectedModeId: 'ask',
          selectedModelId: null,
          modeOptions: [{ value: 'ask', label: 'Ask' }],
          modelOptions: [],
          onModeChange: () => undefined,
          onModelChange: () => undefined,
          onSendMessage: async () => true,
          onStop: () => undefined,
          onRemoveQueueItem: async () => undefined,
        })
      );
    });
  };

  it('hides the desktop permission button when the selected Role pins permission', async () => {
    await renderPermissionModeCase({ modeId: 'ask' });
    expect(container.querySelector('[data-testid="desktop-permission-mode-button"]')).toBeNull();
  });

  it('keeps the desktop permission button when the selected Role does not pin it', async () => {
    await renderPermissionModeCase({});
    expect(
      container.querySelector('[data-testid="desktop-permission-mode-button"]')
    ).not.toBeNull();
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    await resources.dispose();
    getDefaultStore().set(runtimeAtom, null);
    getDefaultStore().set(localProbeResultAtom, null);
    getDefaultStore().set(authTokenAtom, null);
    getDefaultStore().set(currentWorkspaceIdAtom, null);
    getDefaultStore().set(sessionMetaCacheAtom, {});
    getDefaultStore().set(setWorkspaceContextAtom, { slug: null, workspaceId: null });
    vi.restoreAllMocks();
    localStorage.removeItem('lody-mobile-keyboard-action');
    Reflect.deleteProperty(window, '__LODY_NATIVE__');
    Reflect.deleteProperty(window.navigator, 'userAgent');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    root = null;
    container?.remove();
    container = null;
  });

  let nextSession = 0;
  async function renderComposer({
    sessionId = `focus-${++nextSession}`,
    onSendMessage,
    isArchived = false,
    composerRef,
    claimNavigationFocus,
    isVisible = true,
    overrides = {},
    retireOnCommit = false,
  }: {
    sessionId?: string;
    onSendMessage: SessionChatInputAreaProps['onSendMessage'];
    isArchived?: boolean;
    isVisible?: boolean;
    overrides?: Partial<SessionChatInputAreaProps>;
    retireOnCommit?: boolean;
    composerRef?: RefObject<SessionChatInputAreaHandle | null>;
    claimNavigationFocus?: () => boolean;
  }) {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    await act(async () => {
      root!.render(
        createElement(
          Fragment,
          null,
          createElement(ScopeSwitchOnCommit, {
            retire: retireOnCommit,
            child: createElement(SessionChatInputArea, {
              ref: composerRef,
              isVisible,
              claimNavigationFocus,
              session: {
                id: sessionId,
                userId: 'user-1',
                machineId: 'machine-1',
                cliType: 'builtin',
                agentType: 'codex',
                status: { type: 'idle' },
                isArchived,
                createdAt: '2026-09-05T00:00:00.000Z',
              } as SessionMeta,
              sessionLocalProjectRootPath: null,
              isMachineRemoved: false,
              isAgentBusy: false,
              isDark: false,
              isEmptyConversation: false,
              selectedModeId: null,
              selectedModelId: null,
              modeOptions: [],
              modelOptions: [],
              onModeChange: () => undefined,
              onModelChange: () => undefined,
              onSendMessage,
              onStop: () => undefined,
              onRemoveQueueItem: async () => undefined,
              initialInputText: 'focus regression draft',
              ...overrides,
            }),
          })
        )
      );
    });
    return composerIn(container!);
  }

  it('confirms removal separately from cancelling or saving a queued edit', async () => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const rows = ['Keep', 'Remove'];
    const submitted: SessionInputBlock[][] = [];
    const props = {
      composerRef,
      sessionId: 'queue-delete',
      onSendMessage: async (blocks: SessionInputBlock[]) => {
        submitted.push(blocks);
        return true;
      },
    };
    await renderComposer({ ...props, overrides: { initialInputText: 'Draft' } });
    await act(async () => composerRef.current!.beginQueueEdit('Remove'));
    const textarea = await renderComposer({
      ...props,
      overrides: {
        queueEdit: {
          cid: 'second',
          position: 2,
          keptBlocks: [],
          onRemoveKeptBlock: () => undefined,
        },
        onQueueEditDelete: async () => {
          rows.pop();
          composerRef.current!.finishQueueEdit('restore');
        },
      },
    });
    const trigger = container!.querySelector<HTMLButtonElement>(
      '[data-queue-edit-banner] button[aria-haspopup="dialog"]'
    )!;
    const answer = (label: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
        (button) => button.textContent === label
      )!;
    await act(async () => trigger.click());
    await act(async () => answer('Cancel').click());
    expect(rows).toEqual(['Keep', 'Remove']);
    expect(textarea.value).toBe('Remove');
    await act(async () => trigger.click());
    await act(async () => answer('Delete').click());
    expect(rows).toEqual(['Keep']);
    expect(textarea.value).toBe('Draft');
    expect(submitted).toEqual([]);
  });

  it('edits a queued message in the composer and hands the stashed draft back', async () => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submitted: SessionInputBlock[][] = [];
    let cancelled = 0;
    const queueEdit = {
      cid: 'second',
      position: 2,
      keptBlocks: [],
      onRemoveKeptBlock: () => undefined,
    };
    const props = (editing: boolean) => ({
      composerRef,
      onSendMessage: async (blocks: SessionInputBlock[]) => {
        submitted.push(blocks);
        return true;
      },
      overrides: {
        initialInputText: 'My own unsent draft',
        queueEdit: editing ? queueEdit : null,
        onQueueEditCancel: () => {
          cancelled += 1;
        },
      },
    });
    const sessionId = 'queue-edit-composer';
    let textarea = await renderComposer({ sessionId, ...props(false) });
    expect(textarea.value).toBe('My own unsent draft');

    // Start: the draft steps aside, the row's text arrives, Send becomes Save + Cancel.
    await act(async () => composerRef.current!.beginQueueEdit('Queued text to fix'));
    textarea = await renderComposer({ sessionId, ...props(true) });
    expect(textarea.value).toBe('Queued text to fix');
    expect(container!.querySelector('[data-queue-edit-banner]')?.textContent).toContain(
      'Editing queued message 2'
    );
    expect(container!.querySelector('button[aria-label="Send"]')).toBeNull();
    expect(container!.querySelector('[data-testid="composer-queue-edit-save"]')).toBeTruthy();

    // Escape cancels without sending and restores the draft.
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect(cancelled).toBe(1);
    expect(submitted).toEqual([]);
    textarea = await renderComposer({ sessionId, ...props(false) });
    expect(textarea.value).toBe('My own unsent draft');

    // Save: the edited text goes to the host, then the draft comes back.
    await act(async () => composerRef.current!.beginQueueEdit('Queued text to fix'));
    textarea = await renderComposer({ sessionId, ...props(true) });
    await act(async () => textarea.edit('Queued text, fixed', 'Queued text, fixed'.length));
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="composer-queue-edit-save"]')!
        .click();
    });
    expect(submitted).toEqual([
      [expect.objectContaining({ type: 'text', text: 'Queued text, fixed' })],
    ]);
    textarea = await renderComposer({ sessionId, ...props(false) });
    expect(textarea.value).toBe('My own unsent draft');
  });

  it('closes an open menu before Escape ends a queued edit', async () => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    let cancelled = 0;
    const textarea = await renderComposer({
      composerRef,
      onSendMessage: async () => true,
      overrides: {
        initialInputText: '',
        queueEdit: {
          cid: 'first',
          position: 1,
          keptBlocks: [],
          onRemoveKeptBlock: () => undefined,
        },
        onQueueEditCancel: () => {
          cancelled += 1;
        },
      },
    });
    const claimed = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    claimed.preventDefault();
    await act(async () => textarea.dispatchEvent(claimed));
    expect(cancelled).toBe(0);
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect(cancelled).toBe(1);
  });

  it('retires the shown prompt suggestion once a sent message is accepted', async () => {
    const store = getDefaultStore();
    let publish: ((text: string | null) => void) | undefined;
    store.set(runtimeAtom, {
      workspaceId: 'workspace-upload',
      workspaceSlug: 'workspace-upload',
      sendResources: resources,
      subscribePromptSuggestion: (
        _machineId: string,
        _sessionId: string,
        listener: (text: string | null) => void
      ) => {
        publish = listener;
        listener('Run the tests');
        return () => {
          publish = undefined;
        };
      },
    } as never);
    store.set(setWorkspaceContextAtom, {
      slug: 'workspace-upload',
      workspaceId: 'workspace-upload' as never,
    });
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId('suggestion-send' as never)]: { machineId: 'machine-1' } as SessionMeta,
    });
    const accept = deferredBoolean();
    const submitted: unknown[] = [];
    const controller = new AbortController();
    const notices: string[] = [];
    clientPluginEvents
      .subscribe('workspace-upload', controller.signal, (error) => {
        throw error;
      })
      .on('ui.message.submitted', (event) => {
        notices.push(event.session.sessionId);
      });
    const textarea = await renderComposer({
      sessionId: 'suggestion-send',
      onSendMessage: (blocks) => {
        submitted.push(blocks);
        return accept.promise;
      },
      overrides: { initialInputText: '' },
    });
    const hint = () => container!.querySelector('[data-prompt-suggestion]');
    expect(hint()?.textContent).toContain('Run the tests');
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      );
    });
    expect(textarea.value).toBe('Run the tests');
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(submitted).toHaveLength(1);
    expect(notices).toEqual([]);
    await act(async () => accept.resolve(true));
    controller.abort();
    expect(notices).toEqual(['suggestion-send']);
    // The previous turn is still running: the daemon has not replaced the suggestion yet.
    await act(async () => publish?.('Run the tests'));
    expect(textarea.value).toBe('');
    expect(hint()).toBeNull();
    await act(async () => publish?.('Open a PR'));
    expect(hint()?.textContent).toContain('Open a PR');
  });

  it('makes a permission picked inside a conversation the next new conversation default', async () => {
    const send = async (sessionId: string, modeId: string) => {
      const textarea = await renderComposer({
        sessionId,
        onSendMessage: async () => true,
        overrides: {
          session: {
            id: sessionId,
            userId: 'user-1',
            machineId: 'machine-1',
            agentConfigId: 'agent-learn',
            cliType: 'builtin',
            agentType: 'claude',
            status: { type: 'idle' },
            isArchived: false,
            createdAt: '2026-11-26T00:00:00.000Z',
          } as SessionMeta,
          selectedModeId: modeId,
          modeOptions: [
            { value: 'default', label: 'Ask' },
            { value: 'bypassPermissions', label: 'Full access' },
            { value: 'plan', label: 'Plan' },
          ],
        },
      });
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        );
      });
    };
    const startMode = () => readAgentStartDefaults({ id: 'agent-learn' as never })?.modeId;

    await send('learn-full-access', 'bypassPermissions');
    expect(startMode()).toBe('bypassPermissions');

    // Plan is a one-turn choice and keeps the permission learned before it.
    await send('learn-plan', 'plan');
    expect(startMode()).toBe('bypassPermissions');

    // A Role's values belong to the Role, not to the person's own defaults.
    sessionAgentRoleState.control = {
      items: [],
      selectedRoleId: null,
      onSelect: () => undefined,
      turnSelection: { agentRoleId: 'role-1' as AgentRoleId, agentRoleRevision: 1 },
    };
    await send('learn-role', 'default');
    expect(startMode()).toBe('bypassPermissions');
  });

  it('restores an archived conversation from the composer without losing its draft', async () => {
    let finishRestore!: () => void;
    const restore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRestore = resolve;
        })
    );
    const onSendMessage = vi.fn(async () => true);
    const textarea = await renderComposer({
      sessionId: 'restore-composer-test',
      isArchived: true,
      onSendMessage,
      overrides: { onRestoreSession: restore },
    });
    expect(textarea.disabled).toBe(true);
    const button = [...container!.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('Restore session')
    )!;
    expect(button).toBeTruthy();
    await act(async () => {
      button.click();
      button.click();
    });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    await act(async () => {
      finishRestore();
    });
    await renderComposer({
      sessionId: 'restore-composer-test',
      isArchived: false,
      onSendMessage,
      overrides: { onRestoreSession: restore },
    });
    expect(composerIn(container!).disabled).toBe(false);
    expect(composerIn(container!).value).toBe('focus regression draft');
    expect(
      [...container!.querySelectorAll('button')].some((item) =>
        item.textContent?.includes('Restore session')
      )
    ).toBe(false);
    expect(onSendMessage).not.toHaveBeenCalled();
  });

  it('keeps an archived conversation recoverable when restoration fails', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const notify = vi.spyOn(toast, 'error').mockImplementation(() => '' as never);
    try {
      const textarea = await renderComposer({
        sessionId: 'restore-composer-failure',
        isArchived: true,
        onSendMessage: async () => true,
        overrides: {
          onRestoreSession: async () => {
            throw new Error('restore failed');
          },
        },
      });
      const button = [...container!.querySelectorAll('button')].find((item) =>
        item.textContent?.includes('Restore session')
      )!;
      await act(async () => {
        button.click();
      });
      expect(textarea.disabled).toBe(true);
      expect(button.disabled).toBe(false);
      expect(notify).toHaveBeenCalled();
    } finally {
      report.mockRestore();
      notify.mockRestore();
    }
  });

  it.each([
    { label: 'remote', sessionMachineId: 'machine-remote', localMachineId: 'machine-local' },
    { label: 'same-machine', sessionMachineId: 'machine-local', localMachineId: 'machine-local' },
  ])(
    'offers project and machine skills for a $label local-project session and expands SKILL.md on send',
    async ({ label, sessionMachineId, localMachineId }) => {
      const store = getDefaultStore();
      const workspaceId = `workspace-skills-${label}`;
      const sessionId = `skill-session-${label}-${++nextSession}`;
      const localProjectId = `local-project-${label}`;
      store.set(userAtom, { id: 'user-1' } as never);
      store.set(currentWorkspaceIdAtom, workspaceId as never);
      store.set(localProbeResultAtom, { ok: true, machineId: localMachineId });

      const control = vi.fn(
        async (request: {
          type: string;
          machineId?: string;
          workspaceId?: string;
          localProjectId?: string;
        }) => {
          if (request.type === 'local-project/list-skills') {
            return {
              ok: true,
              type: request.type,
              result: {
                groups: [
                  {
                    scope: 'project',
                    dir: '.agents/skills',
                    truncated: false,
                    skills: [
                      {
                        id: 'sample-skill',
                        name: 'sample-skill',
                        relativePath: '.agents/skills/sample-skill/SKILL.md',
                        isSymlink: false,
                      },
                    ],
                  },
                ],
                contentFingerprint: 'project-fingerprint',
              },
            };
          }
          if (request.type === 'local-project/list-global-skills') {
            return {
              ok: true,
              type: request.type,
              result: {
                groups: [
                  {
                    scope: 'global',
                    dir: '~/.gemini/config/skills',
                    truncated: false,
                    skills: [
                      {
                        id: 'machine-skill',
                        name: 'machine-skill',
                        relativePath: '~/.gemini/config/skills/machine-skill/SKILL.md',
                        absolutePath: '~/.gemini/config/skills/machine-skill/SKILL.md',
                        isSymlink: false,
                      },
                    ],
                  },
                ],
                contentFingerprint: 'global-fingerprint',
              },
            };
          }
          throw new Error(`Unexpected local project control request: ${request.type}`);
        }
      );
      store.set(runtimeAtom, {
        workspaceId,
        sendResources: resources,
        requestLocalProjectControl: control,
      } as never);

      const submitted: SessionInputBlock[][] = [];
      const textarea = await renderComposer({
        sessionId,
        onSendMessage: async (blocks) => {
          submitted.push(blocks);
          return true;
        },
        overrides: {
          initialInputText: '',
          session: {
            id: sessionId,
            userId: 'user-1',
            machineId: sessionMachineId,
            cliType: 'builtin',
            agentType: 'antigravity',
            status: { type: 'idle' },
            isArchived: false,
            createdAt: '2026-09-05T00:00:00.000Z',
            project: { kind: 'local', localProjectId, branch: 'main' },
          } as SessionMeta,
        },
      });

      textarea.focus();
      await act(async () => textarea.edit('¥', 1));
      await act(async () => {});
      await act(async () => {});

      const projectRequest = control.mock.calls.find(
        ([request]) => (request as { type: string }).type === 'local-project/list-skills'
      )?.[0] as { machineId?: string; workspaceId?: string; localProjectId?: string } | undefined;
      expect(projectRequest).toMatchObject({
        machineId: sessionMachineId,
        workspaceId,
        localProjectId,
      });
      expect(
        control.mock.calls.some(
          ([request]) => (request as { type: string }).type === 'local-project/list-global-skills'
        )
      ).toBe(true);
      expect(document.body.textContent).toContain('sample-skill');
      expect(document.body.textContent).toContain('machine-skill');

      await act(async () => textarea.edit('', 0));
      await act(async () => {});
      await act(async () => textarea.edit('¥sample', 7));
      await act(async () => {});
      await act(async () => {});
      expect(document.body.textContent).toContain('sample-skill');
      expect(document.body.textContent).not.toContain('machine-skill');
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        );
      });
      expect(textarea.value.trimEnd()).toBe('$sample-skill');

      await act(async () => {});
      await submit('button');
      expect(submitted).toEqual([
        [
          expect.objectContaining({
            type: 'text',
            text: 'use /sample-skill [Skill Path](.agents/skills/sample-skill/SKILL.md)',
          }),
        ],
      ]);
    }
  );

  it.each([
    ['codex', 'antigravity'],
    ['antigravity', 'codex'],
  ])('round-trips a selected skill from %s to %s through plain text', async (from, to) => {
    const store = getDefaultStore();
    const workspaceId = `workspace-paste-${from}`;
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(currentWorkspaceIdAtom, workspaceId as never);
    const relativePath = '.agents/skills/style-check/SKILL.md';
    const group = {
      scope: 'project',
      dir: '.agents/skills',
      truncated: false,
      skills: [{ id: 'style-check', name: 'style-check', relativePath, isSymlink: false }],
    };
    store.set(runtimeAtom, {
      workspaceId,
      sendResources: resources,
      requestLocalProjectControl: async ({ type }: { type: string }) => ({
        ok: true,
        type,
        result: {
          groups: type === 'local-project/list-skills' ? [group] : [],
          contentFingerprint: type,
        },
      }),
    } as never);
    const submitted: SessionInputBlock[][] = [];
    const open = (agentType: string, initialInputText: string) => {
      const sessionId = `paste-${agentType}-${++nextSession}`;
      return renderComposer({
        sessionId,
        onSendMessage: async (blocks) => {
          submitted.push(blocks);
          return true;
        },
        overrides: {
          initialInputText,
          session: {
            id: sessionId,
            userId: 'user-1',
            machineId: 'machine-1',
            cliType: 'builtin',
            agentType,
            status: { type: 'idle' },
            isArchived: false,
            createdAt: '2026-09-05T00:00:00.000Z',
            project: { kind: 'local', localProjectId: 'demo', branch: 'main' },
          } as SessionMeta,
        },
      });
    };
    const source = await open(from, '');
    source.focus();
    await act(async () => source.type('$style'));
    await act(async () => {
      source.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
    });
    await act(async () => source.type('Review the intro.'));
    expect(source.value).toBe('$style-check Review the intro.');
    source.select();
    const data = new Map<string, string>();
    const copy = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(copy, 'clipboardData', { value: { setData: data.set.bind(data) } });
    await act(async () => {
      source.dispatchEvent(copy);
    });
    const expanded = `use /style-check [Skill Path](${relativePath})`;
    expect(data.get('text/plain')).toBe(`${expanded} Review the intro.`);

    const destination = await open(to, 'Draft: replace me please.');
    destination.focus();
    destination.setSelectionRange(7, 17);
    const clipboard = data.get('text/plain')!;
    const plainShortcut = { key: 'V', shiftKey: true, metaKey: true, bubbles: true };
    // Lexical checks the event class before inserting plain text in jsdom.
    vi.stubGlobal('ClipboardEvent', Event);
    try {
      await act(async () => {
        destination.dispatchEvent(new KeyboardEvent('keydown', plainShortcut));
        destination.dispatchEvent(createPasteEvent(clipboard));
      });
      expect(destination.value).toBe(`Draft: ${clipboard} please.`);
      expect(destination.element.querySelector('[data-mention-kind="skill"]')).toBeNull();

      // A canceled shortcut must not disable a later paste from the Edit menu.
      destination.setSelectionRange(7, 7 + clipboard.length);
      await act(async () => {
        destination.dispatchEvent(new KeyboardEvent('keydown', plainShortcut));
        destination.dispatchEvent(new KeyboardEvent('keyup', plainShortcut));
        destination.dispatchEvent(createPasteEvent(clipboard));
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(destination.value).toBe('Draft: $style-check Review the intro. please.');
    expect(destination.selectionStart).toBe('Draft: $style-check Review the intro.'.length);
    expect(
      destination.element
        .querySelector('[data-mention-kind="skill"]')
        ?.getAttribute('data-mention-value')
    ).toBe('style-check');
    await submit('button');
    expect(submitted[0]?.[0]).toMatchObject({
      type: 'text',
      text: `Draft: ${expanded} Review the intro. please.`,
      spans: [
        expect.objectContaining({
          kind: 'skill',
          target: 'style-check',
          start: 7,
          end: 7 + expanded.length,
        }),
      ],
    });
  });

  it('keeps a no-project session free of project skill scans', async () => {
    const store = getDefaultStore();
    const workspaceId = 'workspace-no-project-skills';
    const sessionId = `no-project-skill-${++nextSession}`;
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(currentWorkspaceIdAtom, workspaceId as never);
    const control = vi.fn(async (request: { type: string }) => {
      if (request.type === 'local-project/list-global-skills') {
        return {
          ok: true,
          type: request.type,
          result: {
            groups: [
              {
                scope: 'global',
                dir: '~/.agents/skills',
                truncated: false,
                skills: [
                  {
                    id: 'machine-skill',
                    name: 'machine-skill',
                    relativePath: '~/.agents/skills/machine-skill/SKILL.md',
                    absolutePath: '~/.agents/skills/machine-skill/SKILL.md',
                    isSymlink: false,
                  },
                ],
              },
            ],
            contentFingerprint: 'global-fingerprint',
          },
        };
      }
      throw new Error(`Unexpected local project control request: ${request.type}`);
    });
    store.set(runtimeAtom, {
      workspaceId,
      sendResources: resources,
      requestLocalProjectControl: control,
    } as never);

    const textarea = await renderComposer({
      sessionId,
      onSendMessage: async () => true,
      overrides: { initialInputText: '' },
    });
    textarea.focus();
    textarea.type('¥');
    await act(async () => {});
    await act(async () => {});

    expect(control.mock.calls.map(([request]) => (request as { type: string }).type)).toEqual([
      'local-project/list-global-skills',
    ]);
    expect(document.body.textContent).toContain('machine-skill');
  });

  async function submit(source: 'keyboard' | 'button') {
    await act(async () => {
      if (source === 'keyboard') {
        composerIn(container!).dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        );
      } else {
        container!.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
      }
    });
  }

  it.each([true, false])(
    'retires command hydration only after /compact acceptance=%s',
    async (accepted) => {
      const acceptance = deferredBoolean();
      const submitted: SessionInputBlock[][] = [];
      const textarea = await renderComposer({
        onSendMessage: (blocks) => {
          submitted.push(blocks);
          return acceptance.promise;
        },
        overrides: {
          initialInputText: '',
          availableCommands: [{ name: 'compact', description: 'Compact history' }],
        },
      });
      const commandRanges = () => container!.querySelectorAll('[data-mention-kind="command"]');
      const input = async (text: string, inputType = 'insertText') => {
        await act(async () => {
          textarea.focus();
          void inputType;
          textarea.edit(text, text.length);
        });
      };
      await input('/compact');
      // Commit the command menu item before submitting the message.
      await act(async () => {
        textarea.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        );
      });
      const commandDraft = textarea.value;
      expect(commandDraft.trimEnd()).toBe('/compact');
      expect(commandRanges().length).toBeGreaterThan(0);
      await submit('button');
      expect(submitted[0]).toMatchObject([{ type: 'text', text: '/compact' }]);
      expect(textarea.value).toBe('');
      await act(async () => acceptance.resolve(accepted));
      if (!accepted) {
        expect(textarea.value).toBe(commandDraft);
        expect(commandRanges().length).toBeGreaterThan(0);
        expect(commandRanges()[0]?.textContent).toBe('/compact');
        return;
      }
      expect(textarea.value).toBe('');
      // A first fragment shorter than /compact must not consume its stale seed.
      const mixedText = '中文测试123456789';
      for (let length = 1; length <= mixedText.length; length++) {
        await input(mixedText.slice(0, length));
      }
      expect(commandRanges()).toHaveLength(0);
      textarea.select();
      await input('', 'deleteContentBackward');
      await input(mixedText, 'historyUndo');
      expect(textarea.value).toBe(mixedText);
      expect(commandRanges()).toHaveLength(0);
    }
  );

  it('inserts a quote at the caret, preserves it after rejection, and restores deletion with undo/redo', async () => {
    scheduleMachine.value = { protocolCapabilities: { messageQuotes: 1 } } as MachineMeta;
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submitted: SessionInputBlock[][] = [];
    const textarea = await renderComposer({
      composerRef,
      onSendMessage: async (blocks) => {
        submitted.push(blocks);
        return false;
      },
    });
    textarea.focus();
    textarea.setSelectionRange(0, 0);
    await act(async () => {
      expect(composerRef.current!.addMessageQuote('原文\n\n```ts\nconst n = 1;\n```')).toBe(true);
    });
    const quotedDraft = textarea.value;
    expect(quotedDraft).toContain('focus regression draft');
    const quoteEnd = quotedDraft.indexOf('focus regression draft');
    textarea.setSelectionRange(0, 0);
    await act(async () =>
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })
      )
    );
    expect(textarea.value).toBe(' focus regression draft');
    await act(async () =>
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
      )
    );
    expect(textarea.value).toBe(quotedDraft);
    await act(async () =>
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'z',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      )
    );
    expect(textarea.value).toBe(' focus regression draft');
    await act(async () =>
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
      )
    );
    textarea.setSelectionRange(quoteEnd, quoteEnd);
    await submit('button');
    expect(textarea.value).toBe(quotedDraft);
    const block = submitted[0]![0]!;
    expect(block).toMatchObject({
      type: 'text',
      text: expect.stringContaining('> 原文\n> \n> ```ts'),
      spans: [{ kind: 'message_quote', quoteVersion: 1 }],
    });
    await submit('button');
    expect(submitted[1]).toEqual(submitted[0]);
  });

  it('sends the selected Markdown snapshot in the actual session input', async () => {
    scheduleMachine.value = { protocolCapabilities: { messageQuotes: 1 } } as MachineMeta;
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submitted: SessionInputBlock[][] = [];
    await renderComposer({
      composerRef,
      onSendMessage: async (blocks) => {
        submitted.push(blocks);
        return true;
      },
    });
    const region = document.createElement('div');
    region.innerHTML =
      '<div data-message-quote-text><p><strong>Important</strong> <a href="https://example.com">guide</a></p><ul><li>first</li><li>second</li></ul></div>';
    document.body.append(region);
    const range = document.createRange();
    range.selectNodeContents(region.querySelector('[data-message-quote-text]')!);
    const markdown = selectedMessageMarkdown(range, region);
    region.remove();
    expect(markdown).toBe('**Important** [guide](https://example.com)\n\n* first\n* second');
    await act(async () => {
      expect(composerRef.current!.addMessageQuote(markdown)).toBe(true);
    });
    await submit('button');
    expect(submitted[0]?.[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(formatMessageQuote(markdown)),
      spans: [{ kind: 'message_quote', quoteVersion: 1 }],
    });
  });

  it('inserts at the saved composer caret after focus leaves, without sending', async () => {
    scheduleMachine.value = { protocolCapabilities: { messageQuotes: 1 } } as MachineMeta;
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submitted: SessionInputBlock[][] = [];
    const textarea = await renderComposer({
      composerRef,
      onSendMessage: async (blocks) => {
        submitted.push(blocks);
        return true;
      },
    });
    textarea.focus();
    textarea.setSelectionRange(6, 6);
    textarea.blur();
    await act(async () => {
      expect(composerRef.current!.addMessageQuote('Keep this')).toBe(true);
    });
    expect(submitted).toHaveLength(0);
    expect(textarea.value.startsWith('focus ')).toBe(true);
    expect(textarea.value.endsWith(' regression draft')).toBe(true);
    await submit('button');
    const block = submitted[0]![0]!;
    expect(block).toMatchObject({
      type: 'text',
      spans: [{ kind: 'message_quote', quoteVersion: 1 }],
    });
    const sent = block.type === 'text' ? block.text : '';
    expect(sent).toBe('focus ' + formatMessageQuote('Keep this') + ' regression draft');
  });

  it('preserves a quote draft when the target machine loses support', async () => {
    scheduleMachine.value = { protocolCapabilities: { messageQuotes: 1 } } as MachineMeta;
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submitted: SessionInputBlock[][] = [];
    const sessionId = `quote-capability-${++nextSession}`;
    const props = {
      sessionId,
      composerRef,
      onSendMessage: async (blocks: SessionInputBlock[]) => {
        submitted.push(blocks);
        return true;
      },
    };
    const textarea = await renderComposer(props);
    await act(async () => {
      expect(composerRef.current!.addMessageQuote('Keep this snapshot')).toBe(true);
    });
    const draft = textarea.value;
    scheduleMachine.value = null;
    await renderComposer(props);
    vi.spyOn(toast, 'error').mockImplementation(() => 'toast');
    await submit('button');
    expect(submitted).toEqual([]);
    expect(textarea.value).toBe(draft);
    await act(async () => {
      expect(composerRef.current!.addMessageQuote('Unsupported')).toBe(false);
    });
    expect(textarea.value).toBe(draft);
  });

  it('restores a persisted quote snapshot on mount and retires it only after acceptance', async () => {
    const workspace = 'quote-restart-workspace';
    const sessionId = `quote-restart-${++nextSession}`;
    getDefaultStore().set(currentWorkspaceIdAtom, workspace as never);
    scheduleMachine.value = { protocolCapabilities: { messageQuotes: 1 } } as MachineMeta;
    const quote = formatMessageQuote('Snapshot after restart\n  keep indentation');
    const key = conversationQuoteDraftKey(workspace, sessionId);
    localStorage.setItem(
      key,
      JSON.stringify({
        text: quote + '\n\nWhy?',
        spans: [
          {
            start: 0,
            end: quote.length,
            kind: 'message_quote',
            quoteVersion: 1,
            label: '[Quote]',
            target: 'restored-quote',
          },
        ],
      })
    );
    const submitted: SessionInputBlock[][] = [];
    const textarea = await renderComposer({
      sessionId,
      onSendMessage: async (blocks) => {
        submitted.push(blocks);
        return true;
      },
    });
    expect(textarea.value).toContain('[Quote]');
    expect(textarea.value).toContain('Why?');
    expect(textarea.value).not.toContain('keep indentation');
    await submit('button');
    expect(submitted[0]).toMatchObject([
      {
        type: 'text',
        text: quote + '\n\nWhy?',
        spans: [{ kind: 'message_quote', target: 'restored-quote', quoteVersion: 1 }],
      },
    ]);
    expect(textarea.value).toBe('');
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('restores inline spacing and committed role identity beside a quote', async () => {
    const workspace = 'quote-mention-workspace';
    const sessionId = `quote-mention-${++nextSession}`;
    getDefaultStore().set(currentWorkspaceIdAtom, workspace as never);
    scheduleMachine.value = { protocolCapabilities: { messageQuotes: 1 } } as MachineMeta;
    const quote = formatMessageQuote('Original source');
    const text = `Before ${quote} after @original-role`;
    const roleStart = text.indexOf('@original-role');
    const key = conversationQuoteDraftKey(workspace, sessionId);
    localStorage.setItem(
      key,
      JSON.stringify({
        text,
        spans: [
          {
            start: 7,
            end: 7 + quote.length,
            kind: 'message_quote',
            quoteVersion: 1,
            label: '[Quote]',
            target: 'inline-quote',
          },
        ],
        mentions: [
          { start: roleStart, end: text.length, value: 'stable-role-id', kind: 'agent_role' },
        ],
      })
    );
    const textarea = await renderComposer({ sessionId, onSendMessage: async () => false });
    expect(textarea.value).toBe('Before \u2007[Quote]\u2007 after @original-role');
    expect(
      container!.querySelector(
        '[data-mention-kind="agent_role"][data-mention-value="stable-role-id"]'
      )
    ).not.toBeNull();
    await submit('button');
    expect(textarea.value).toBe('Before \u2007[Quote]\u2007 after @original-role');
    expect(
      container!.querySelector(
        '[data-mention-kind="agent_role"][data-mention-value="stable-role-id"]'
      )
    ).not.toBeNull();
    localStorage.removeItem(key);
  });

  it('persists plain composer text across a cold reload and retires it only after acceptance', async () => {
    const workspace = 'plain-draft-restart-workspace';
    const sessionId = `plain-draft-restart-${++nextSession}`;
    getDefaultStore().set(currentWorkspaceIdAtom, workspace as never);
    const key = conversationQuoteDraftKey(workspace, sessionId);

    const firstInput = await renderComposer({
      sessionId,
      overrides: { initialInputText: undefined },
      onSendMessage: async () => true,
    });
    await act(async () => {
      firstInput.edit('先让审核员对照实际尺寸检查一轮，不要直接合并');
    });
    // Keystroke persistence is debounced (300ms) and flushes immediately on unmount.
    expect(localStorage.getItem(key)).toBeNull();

    await act(async () => root?.unmount());
    expect(localStorage.getItem(key)).toBe(
      JSON.stringify({ text: '先让审核员对照实际尺寸检查一轮，不要直接合并' })
    );
    root = null;
    container?.remove();
    container = null;
    evictSessionChatInputMemoryDraftsForTest(sessionId as SessionId);

    const submitted: SessionInputBlock[][] = [];
    const reloadedInput = await renderComposer({
      sessionId,
      overrides: { initialInputText: undefined },
      onSendMessage: async (blocks) => {
        submitted.push(blocks);
        return true;
      },
    });
    expect(reloadedInput.value).toBe('先让审核员对照实际尺寸检查一轮，不要直接合并');

    await submit('button');
    expect(submitted).toEqual([
      [{ type: 'text', text: '先让审核员对照实际尺寸检查一轮，不要直接合并' }],
    ]);
    expect(reloadedInput.value).toBe('');
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('hydrates a persisted composer draft when workspaceId resolves after initial mount instead of wiping it', async () => {
    const workspace = 'delayed-workspace-id';
    const sessionId = `delayed-draft-${++nextSession}`;
    const key = conversationQuoteDraftKey(workspace, sessionId);
    localStorage.setItem(key, JSON.stringify({ text: '等真机同步恢复后再发一版验证' }));
    getDefaultStore().set(currentWorkspaceIdAtom, null);

    const textarea = await renderComposer({
      sessionId,
      overrides: { initialInputText: undefined },
      onSendMessage: async () => true,
    });
    expect(textarea.value).toBe('');
    expect(localStorage.getItem(key)).not.toBeNull();

    await act(async () => {
      getDefaultStore().set(currentWorkspaceIdAtom, workspace as never);
    });
    expect(textarea.value).toBe('等真机同步恢复后再发一版验证');
    expect(localStorage.getItem(key)).toBe(
      JSON.stringify({ text: '等真机同步恢复后再发一版验证' })
    );
    localStorage.removeItem(key);
  });

  it('expands the current quote range when typing and Enter occur before the next render', async () => {
    scheduleMachine.value = { protocolCapabilities: { messageQuotes: 1 } } as MachineMeta;
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submitted: SessionInputBlock[][] = [];
    const textarea = await renderComposer({
      composerRef,
      onSendMessage: async (blocks) => {
        submitted.push(blocks);
        return false;
      },
    });
    await act(async () => {
      expect(composerRef.current!.addMessageQuote('Current snapshot')).toBe(true);
    });
    const original = textarea.value;
    await act(async () => {
      textarea.edit('Prefix ' + original);
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(submitted[0]).toMatchObject([
      {
        type: 'text',
        text: expect.stringContaining('> Current snapshot'),
        spans: [{ kind: 'message_quote', quoteVersion: 1 }],
      },
    ]);
    expect(textarea.value).toBe('Prefix ' + original);
  });

  async function scheduledComposer(
    fail: boolean,
    { repeat, schedules = 3 }: { repeat?: unknown; schedules?: number } = {}
  ) {
    const store = getDefaultStore();
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(currentWorkspaceIdAtom, 'workspace-upload' as never);
    scheduleMachine.value = {
      id: 'machine-1',
      ownerUserId: 'user-1',
      timeZone: 'Asia/Shanghai',
      protocolCapabilities: { schedules },
    } as MachineMeta;
    const docs = new Map<string, LoroDoc>();
    const rows = new Map<string, unknown>();
    const flushed = Promise.withResolvers<void>();
    const port: ScheduleRepositoryPort = {
      openPersistedDoc: async (id) => {
        if (!docs.has(id)) docs.set(id, new LoroDoc());
        return { doc: docs.get(id)! };
      },
      openFlockDoc: async () => ({
        flock: {
          scan: () => [...rows].map(([key, value]) => ({ key: JSON.parse(key), value })),
          get: (key) => rows.get(JSON.stringify(key)),
          set: (key, value) => rows.set(JSON.stringify(key), value),
        },
      }),
      flush: async () => {
        if (fail) throw new Error('Synthetic durable write failure');
        flushed.resolve();
      },
    };
    store.set(runtimeAtom, {
      workspaceId: 'workspace-upload',
      repo: port,
      sendResources: resources,
      withScheduleStore: async (_id: string, write: () => Promise<unknown>) => write(),
    } as never);
    const sessionId = `scheduled-${++nextSession}`;
    localStorage.setItem(
      `lody:scheduledMessageDraft:user-1:workspace-upload:${sessionId}`,
      JSON.stringify({
        at: '2099-01-01T00:00:00.000Z',
        scheduleId: 'scheduled-test',
        activationId: 'activation',
        activityId: 'create',
        ...(repeat ? { repeat } : {}),
      })
    );
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const ordinary: SessionInputBlock[][] = [];
    await renderComposer({
      sessionId,
      composerRef,
      onSendMessage: async (blocks) => {
        ordinary.push(blocks);
        return true;
      },
      overrides: {
        session: {
          id: sessionId,
          userId: 'user-1',
          machineId: 'machine-1',
          agentConfigId: 'agent-1',
          cliType: 'builtin',
          agentType: 'codex',
          createdAt: '2026-01-01T00:00:00Z',
        } as SessionMeta,
      },
    });
    return {
      composerRef,
      ordinary,
      flushed: flushed.promise,
      repository: new ScheduleRepository(port, 'workspace-upload' as never),
    };
  }

  const scheduledActionButton = () =>
    [...container!.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.startsWith('Scheduled')
    );
  const openScheduleEdit = async () => {
    await act(async () => scheduledActionButton()!.click());
  };

  const pressSend = () =>
    act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
    });

  it('saves a repeating send as an interval schedule for this chat, first sent at the chosen time', async () => {
    const h = await scheduledComposer(false, {
      repeat: { every: 3, unit: 'days' },
      schedules: 5,
    });
    await pressSend();
    const saved = await h.repository.read('scheduled-test');
    expect(saved?.definition.trigger).toEqual({
      kind: 'interval',
      everyMs: 3 * 86_400_000,
      anchorAt: '2099-01-01T00:00:00.000Z',
    });
    // A complete message is consumed by its first dispatch, so it must not be one.
    expect(saved?.message).toBeUndefined();
    expect(saved?.prompt).toBe('focus regression draft');
    expect(saved?.definition.destination.kind).toBe('existing_session');
    expect((await h.repository.list())[0]?.scheduledMessage).toBeUndefined();
    expect(h.ordinary).toEqual([]);
    expect(composerIn(container!).value).toBe('');
  });

  it('keeps the draft instead of dropping a reference from a repeating send', async () => {
    const h = await scheduledComposer(false, {
      repeat: { every: 3, unit: 'days' },
      schedules: 5,
    });
    await act(async () => {
      h.composerRef.current!.addCommentReference({
        source: 'lody',
        path: 'notes.ts',
        lineNumber: 1,
        side: 'additions',
        commentBody: 'Review this',
        authorName: 'Reviewer',
      });
    });
    await pressSend();
    expect(await h.repository.read('scheduled-test')).toBeNull();
    expect(h.ordinary).toEqual([]);
    expect(composerIn(container!).value).toBe('focus regression draft');
  });

  it('schedules complete content without sending now and clears only after durable acceptance', async () => {
    const h = await scheduledComposer(false);
    await act(async () => {
      h.composerRef.current!.addCommentReference({
        source: 'lody',
        path: 'notes.ts',
        lineNumber: 1,
        side: 'additions',
        commentBody: 'Review this',
        authorName: 'Reviewer',
      });
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
    });
    const saved = await h.repository.read('scheduled-test');
    expect(
      saved?.message?.inputBlocks.some(
        (block) => block.type === 'text' && block.text === 'focus regression draft'
      )
    ).toBe(true);
    expect(saved?.message?.inputBlocks.some((block) => block.type === 'comment_reference')).toBe(
      true
    );
    expect(h.ordinary).toEqual([]);
    expect((await h.repository.list())[0]?.destination).toEqual({
      kind: 'existing_session',
      sessionId:
        saved?.definition.destination.kind === 'existing_session'
          ? saved.definition.destination.sessionId
          : '',
    });
    expect(composerIn(container!).value).toBe('');
    expect(container!.querySelector('button[aria-label="Send"]')).not.toBeNull();
  });

  it('persists prepared image references in the reservation before releasing the original draft', async () => {
    const h = await scheduledComposer(false);
    getDefaultStore().set(authTokenAtom, 'synthetic-token');
    vi.mocked(uploadSessionImage).mockImplementation(async () => ({
      imageId: 'scheduled-image',
      mimeType: 'image/png',
      fileName: 'sample.png',
      sizeBytes: 15,
      width: 1,
      height: 1,
    }));
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: () => 'blob:scheduled-image',
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    await act(async () => {
      h.composerRef.current!.handleImageDrop([
        new File(['synthetic-image'], 'sample.png', { type: 'image/png' }),
      ]);
    });
    expect(container!.querySelector('img[alt="sample.png"]')).not.toBeNull();
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
      await h.flushed;
    });
    const saved = await h.repository.read('scheduled-test');
    expect(saved?.message?.inputBlocks).toContainEqual(
      expect.objectContaining({ type: 'image', imageId: 'scheduled-image' })
    );
    expect(h.ordinary).toEqual([]);
    expect(container!.querySelector('img[alt="sample.png"]')).toBeNull();
  });

  it('keeps the original text and time after a schedule write fails', async () => {
    const h = await scheduledComposer(true);
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
    });
    expect(h.ordinary).toEqual([]);
    expect(await h.repository.list()).toEqual([]);
    expect(composerIn(container!).value).toBe('focus regression draft');
    expect(scheduledActionButton()).not.toBeNull();
  });

  const clickText = async (text: string) => {
    await act(async () => {
      const button = [...document.querySelectorAll('button')].find(
        (node) => node.textContent === text
      )!;
      button.click();
    });
  };

  it('edits the composer schedule and sends using the shared updated time', async () => {
    const options = new Intl.DateTimeFormat().resolvedOptions();
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      ...options,
      timeZone: 'Asia/Shanghai',
    });
    const h = await scheduledComposer(false);
    expect(scheduledActionButton()).not.toBeNull();
    await openScheduleEdit();
    const field = document.querySelector<HTMLInputElement>('input[type=datetime-local]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        field,
        '2099-01-02T09:30'
      );
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await clickText('Apply');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click()
    );
    expect((await h.repository.read('scheduled-test'))?.definition.trigger).toEqual({
      kind: 'once',
      at: '2099-01-02T01:30:00.000Z',
    });
    expect(scheduledActionButton()).toBeUndefined();
  });

  it('cancels scheduling from the composer while retaining the message draft', async () => {
    await scheduledComposer(false);
    await openScheduleEdit();
    await clickText('Remove time');
    expect(composerIn(container!).value).toBe('focus regression draft');
    expect(container!.querySelector('button[aria-label="Send"]')).not.toBeNull();
    expect(scheduledActionButton()).toBeUndefined();
  });

  async function attachDrafts(composerRef: RefObject<SessionChatInputAreaHandle | null>) {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: () => 'blob:draft',
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    await act(async () =>
      composerRef.current!.handleImageDrop([
        new File(['synthetic-image'], 'sample.png', { type: 'image/png' }),
        new File(['synthetic-file'], 'notes.txt', { type: 'text/plain' }),
      ])
    );
  }

  it('stages a document selection beside the existing prompt and preserves it after rejected send', async () => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submissions: SessionInputBlock[][] = [];
    const textarea = await renderComposer({
      composerRef,
      onSendMessage: async (blocks) => {
        submissions.push(blocks);
        return false;
      },
    });
    await act(async () => {
      composerRef.current!.setInputText('Keep this prompt');
    });
    textarea.setSelectionRange(0, 4);
    await act(async () => {
      expect(
        composerRef.current!.addDocumentSelection({
          path: 'reports/annual.pdf',
          location: 'Page 3',
          text: 'Revenue increased.',
          comment: 'Explain why',
        })
      ).toBe(true);
    });
    expect(textarea.value).toContain('Keep this prompt');
    expect(textarea.value).toContain('annual.pdf');
    await submit('keyboard');
    expect(submissions[0]).toMatchObject([
      { type: 'text', text: expect.stringContaining('Keep this prompt\n\nDocument selection') },
    ]);
    expect((submissions[0][0] as { text: string }).text).toContain(
      'File: reports/annual.pdf\nLocation: Page 3\nSelected content:\nRevenue increased.\nComment:\nExplain why'
    );
    expect(textarea.value).toContain('annual.pdf');
    await submit('keyboard');
    expect(submissions[1]).toEqual(submissions[0]);
  });

  it('rejects image annotations atomically when image input is disabled or the session is archived', async () => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const textarea = await renderComposer({
      composerRef,
      onSendMessage: async () => true,
      overrides: { disableImageUpload: true },
    });
    const original = textarea.value;
    await act(async () => {
      expect(
        composerRef.current!.addDocumentSelection({
          path: 'report.pdf',
          location: 'Page 1',
          image: new File(['png'], 'selection.png', { type: 'image/png' }),
        })
      ).toBe(false);
    });
    expect(textarea.value).toBe(original);
    await renderComposer({ composerRef, isArchived: true, onSendMessage: async () => true });
    await act(async () => {
      expect(
        composerRef.current!.addDocumentSelection({
          path: 'report.pdf',
          location: 'Page 1',
          text: 'excerpt',
        })
      ).toBe(false);
    });
    expect(container!.textContent).not.toContain('report.pdf');
  });

  it('hands annotated pixels and source context to the same send without starting uploads', async () => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
    await renderComposer({
      composerRef,
      onSendMessage: async (...args) => {
        submissions.push(args);
        return false;
      },
    });
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: () => 'blob:selection',
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    const image = new File(['annotated-pixels'], 'report-selection.png', { type: 'image/png' });
    await act(async () => {
      expect(
        composerRef.current!.addDocumentSelection({
          path: 'report.pdf',
          location: 'Page 1',
          comment: 'Review layout',
          image,
        })
      ).toBe(true);
    });
    await submit('keyboard');
    expect(submissions[0][0]).toMatchObject([
      {
        type: 'text',
        text: expect.stringContaining(
          'Annotated image: report-selection.png\nComment:\nReview layout'
        ),
      },
    ]);
    expect(submissions[0][2]?.attachments).toMatchObject([
      { kind: 'image', name: 'report-selection.png', source: image },
    ]);
    await submit('keyboard');
    expect(submissions[1][2]?.attachments).toMatchObject([
      { kind: 'image', name: 'report-selection.png', source: image },
    ]);
  });

  it.each([true, false])(
    'preserves the original screenshot unless markup is accepted: %s',
    async (accept) => {
      const composerRef = createRef<SessionChatInputAreaHandle>();
      const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
      await renderComposer({
        composerRef,
        onSendMessage: async (...args) => {
          submissions.push(args);
          return false;
        },
      });
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: () => 'blob:screenshot',
      });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
      const original = new File(['original-pixels'], 'screenshot.png', { type: 'image/png' });
      await act(async () => composerRef.current!.handleImageDrop([original]));
      await act(async () =>
        container!
          .querySelector<HTMLButtonElement>('button[aria-label="Mark up screenshot.png"]')!
          .click()
      );
      const label = accept ? 'Apply image markup' : 'Cancel image markup';
      await act(async () =>
        Array.from(container!.querySelectorAll('button'))
          .find((button) => button.textContent === label)!
          .click()
      );
      await submit('keyboard');
      const attachments = submissions[0][2]?.attachments;
      expect(attachments).toHaveLength(1);
      if (accept) {
        expect(attachments).toMatchObject([
          { kind: 'image', name: 'screenshot-selection.png', source: { size: 13 } },
        ]);
        expect(submissions[0][0]).toMatchObject([
          { type: 'text', text: expect.stringContaining('Comment:\nFix the header') },
        ]);
      } else {
        expect(attachments).toMatchObject([{ kind: 'image', name: 'screenshot.png' }]);
        const content = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.readAsText(attachments![0].source);
        });
        expect(content).toBe('original-pixels');
      }
    }
  );

  it.each(['keyboard', 'button'] as const)(
    'hands off complete drafts through %s without starting uploads in the composer',
    async (source) => {
      const composerRef = createRef<SessionChatInputAreaHandle>();
      const acceptance = deferredBoolean();
      const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
      const textarea = await renderComposer({
        composerRef,
        onSendMessage: (...args) => {
          submissions.push(args);
          return acceptance.promise;
        },
      });
      await attachDrafts(composerRef);
      expect(container!.textContent).toContain('notes.txt');
      expect(submissions).toEqual([]);
      await submit(source);
      await submit('keyboard');
      expect(submissions).toHaveLength(1);
      expect(submissions[0][0]).toEqual([{ type: 'text', text: 'focus regression draft' }]);
      expect(
        submissions[0][2]?.attachments?.map(({ kind, name, source: bytes }) => ({
          kind,
          name,
          size: bytes.size,
        }))
      ).toEqual([
        { kind: 'image', name: 'sample.png', size: 15 },
        { kind: 'file', name: 'notes.txt', size: 14 },
      ]);
      expect(uploadSessionImage).not.toHaveBeenCalled();
      expect(uploadSessionFile).not.toHaveBeenCalled();
      expect(textarea.disabled).toBe(true);
      await act(async () => acceptance.resolve(true));
      expect(textarea.value).toBe('');
      expect(container!.textContent).not.toContain('notes.txt');
    }
  );

  describe('MCP selection', () => {
    const servers: WorkspaceMcpServerMeta[] = ['files', 'search'].map((id) => ({
      id: id as McpServerId,
      name: id,
      transport: 'stdio',
      createdAt: 1,
      updatedAt: 1,
    }));
    const mcp = (selectedIds: string[]) => ({
      servers,
      selectedIds: selectedIds as McpServerId[],
      onSelectedIdsChange: () => undefined,
    });

    it('cannot send while the selection waits on unread project defaults', async () => {
      const onSendMessage = vi.fn(async () => true);
      await renderComposer({
        onSendMessage,
        overrides: { mcp: mcp([]), mcpSelectionReady: false },
      });
      expect(
        container!.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled
      ).toBe(true);
      expect(container!.textContent).toContain('Loading this project’s default MCP servers…');
      await submit('keyboard');
      expect(onSendMessage).not.toHaveBeenCalled();
    });

    it('sends an explicit one-turn opt-out without changing the next selection', async () => {
      const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
      const onSendMessage: SessionChatInputAreaProps['onSendMessage'] = async (...args) => {
        submissions.push(args);
        return false; // Keep the draft to exercise a second independent send.
      };
      const sessionId = `mcp-opt-out-${++nextSession}`;
      const overrides = {
        mcpSelectionReady: false,
        mcpDefaultsFailed: true,
        onRetryMcpDefaults: () => {},
      };
      await renderComposer({ sessionId, onSendMessage, overrides });
      await submit('keyboard');
      expect(submissions).toEqual([]);
      const optOut = [...container!.querySelectorAll('button')].find(
        (button) => button.textContent === 'Send without MCP'
      )!;
      await act(async () => optOut.click());
      expect(submissions).toHaveLength(1);
      expect(submissions[0][2]?.mcpServerIds).toEqual([]);
      expect(submissions[0][2]?.skipMcpOnce).toBe(true);
      expect(composerIn(container!).value).toBe('focus regression draft');
      await renderComposer({
        sessionId,
        onSendMessage,
        overrides: { mcp: mcp(['files']), mcpSelectionReady: true },
      });
      await submit('keyboard');
      expect(submissions).toHaveLength(2);
      expect(submissions[1][2]?.mcpServerIds).toEqual(['files']);
    });

    it('dispatches the selection shown at the click, not one that changed before acceptance', async () => {
      const acceptance = deferredBoolean();
      const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
      const onSendMessage: SessionChatInputAreaProps['onSendMessage'] = (...args) => {
        submissions.push(args);
        return acceptance.promise;
      };
      const sessionId = `mcp-snapshot-${++nextSession}`;
      await renderComposer({ sessionId, onSendMessage, overrides: { mcp: mcp(['files']) } });
      await submit('button');
      // The project's defaults change while the send is still pending.
      await renderComposer({ sessionId, onSendMessage, overrides: { mcp: mcp(['search']) } });
      await act(async () => acceptance.resolve(true));
      expect(submissions).toHaveLength(1);
      expect(submissions[0][2]?.mcpServerIds).toEqual(['files']);
    });

    it('asks before sending when the execution machine reports a selected server cannot load', async () => {
      const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
      const onSendMessage: SessionChatInputAreaProps['onSendMessage'] = async (...args) => {
        submissions.push(args);
        return false; // Keep the draft so each choice is observed on its own.
      };
      const openSettings = vi.fn();
      const mcpAttention = {
        machineName: 'Tonbo',
        remote: true,
        issuesFor: (ids: readonly McpServerId[]) =>
          ids.includes('search' as McpServerId)
            ? [{ serverId: 'search', serverName: 'PostHog', state: 'needs_sign_in' as const }]
            : [],
        openSettings,
      };
      const sessionId = `mcp-attention-${++nextSession}`;
      await renderComposer({
        sessionId,
        onSendMessage,
        overrides: { mcp: mcp(['files', 'search']), mcpAttention },
      });
      const choose = async (label: string) => {
        const button = [...document.querySelectorAll('button')].find(
          (candidate) => candidate.textContent === label
        );
        if (!button) throw new Error(`Missing ${label}`);
        await act(async () => button.click());
      };

      await submit('keyboard');
      expect(submissions).toEqual([]);
      expect(document.body.textContent).toContain(
        'PostHog is selected, but Tonbo is not signed in.'
      );
      // Tonbo is another machine: a sign-in on this one would not reach it.
      expect(document.querySelector('[data-mcp-remote-hint]')?.textContent).toBe(
        'Sign-in has to happen on Tonbo; signing in on this machine does not make it available there.'
      );
      await choose('Cancel');
      expect(submissions).toEqual([]);
      expect(composerIn(container!).value).toBe('focus regression draft');

      await submit('keyboard');
      await choose('Send without them');
      expect(submissions).toHaveLength(1);
      expect(submissions[0][2]?.mcpServerIds).toEqual(['files']);

      await submit('keyboard');
      await choose('Send anyway');
      expect(submissions).toHaveLength(2);
      expect(submissions[1][2]?.mcpServerIds).toEqual(['files', 'search']);

      await submit('keyboard');
      await choose('Open MCP settings');
      expect(openSettings).toHaveBeenCalledWith('search');
      expect(submissions).toHaveLength(2);

      // Unknown states never pretend to be failures: a selection without issues sends at once.
      await renderComposer({
        sessionId,
        onSendMessage,
        overrides: { mcp: mcp(['files']), mcpAttention },
      });
      await submit('keyboard');
      expect(submissions).toHaveLength(3);
    });
  });

  it('retains all drafts after failed admission and retries the same bytes', async () => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
    const textarea = await renderComposer({
      composerRef,
      onSendMessage: async (...args) => {
        submissions.push(args);
        return false;
      },
    });
    await attachDrafts(composerRef);
    await submit('keyboard');
    expect(textarea.disabled).toBe(false);
    expect(textarea.value).toBe('focus regression draft');
    expect(container!.textContent).toContain('notes.txt');
    await submit('keyboard');
    expect(submissions).toHaveLength(2);
    expect(submissions[1][2]?.attachments).toEqual(submissions[0][2]?.attachments);
  });

  it('retains queue inversion for attachment-only draft handoff', async () => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
    const textarea = await renderComposer({
      composerRef,
      onSendMessage: async (...args) => {
        submissions.push(args);
        return true;
      },
    });
    await attachDrafts(composerRef);
    await act(async () => composerRef.current!.setInputText(''));
    await act(async () =>
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        })
      )
    );
    expect(submissions).toHaveLength(1);
    expect(submissions[0][0]).toEqual([]);
    expect(submissions[0][2]?.invertSubmitBehavior).toBe(true);
    expect(submissions[0][2]?.attachments).toHaveLength(2);
  });

  it.each([
    { isMachineRemoved: true },
    { isExternalHistoryRefreshing: true },
    { durableAgentRoleReady: false },
    { isArchived: true },
    { isVisible: false },
  ])('does not hand off drafts when blocked: %j', async (overrides) => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const sessionId = `blocked-draft-${++nextSession}`;
    const submissions: SessionInputBlock[][] = [];
    const onSendMessage = async (blocks: SessionInputBlock[]) => {
      submissions.push(blocks);
      return true;
    };
    await renderComposer({ composerRef, sessionId, onSendMessage });
    await attachDrafts(composerRef);
    await renderComposer({
      composerRef,
      sessionId,
      onSendMessage,
      isArchived: 'isArchived' in overrides ? overrides.isArchived : false,
      overrides,
    });
    await submit('keyboard');
    expect(submissions).toEqual([]);
    expect(container!.textContent).toContain('notes.txt');
  });

  it('a late draft acceptance preserves an external replacement prompt', async () => {
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const acceptance = deferredBoolean();
    const textarea = await renderComposer({ composerRef, onSendMessage: () => acceptance.promise });
    await attachDrafts(composerRef);
    await submit('keyboard');
    await act(async () => composerRef.current!.setInputText('next message'));
    await act(async () => acceptance.resolve(true));
    expect(textarea.value).toBe('next message');
  });

  it.each([
    ['keyboard', true],
    ['keyboard', false],
    ['button', true],
    ['button', false],
  ] as const)(
    'restores desktop focus after deferred %s acceptance=%s using the real composer',
    async (source, accepted) => {
      const acceptance = deferredBoolean();
      const textarea = await renderComposer({ onSendMessage: () => acceptance.promise });
      textarea.focus();
      await submit(source);
      expect(composerIn(container!).element).toBe(textarea.element);
      expect(textarea.disabled).toBe(true);
      // jsdom leaves disabled controls focused; browsers blur them at this commit.
      document.body.tabIndex = -1;
      document.body.focus();
      document.body.removeAttribute('tabindex');
      await act(async () => acceptance.resolve(accepted));
      expect(textarea.disabled).toBe(false);
      expect(textarea.value).toBe(accepted ? '' : 'focus regression draft');
      expect(document.activeElement).toBe(textarea.element);
    }
  );

  for (const mobilePlatform of ['mobile-browser', 'wide-native'] as const) {
    function setMobilePlatform(returnKey: 'send' | 'default' = 'send') {
      if (returnKey === 'send') localStorage.setItem('lody-mobile-keyboard-action', '"send"');
      let id = 0;
      const frames = new Map<number, FrameRequestCallback>();
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        frames.set(++id, callback);
        return id;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((frame) => {
        frames.delete(frame);
      });
      if (mobilePlatform === 'wide-native') {
        Object.defineProperty(window, '__LODY_NATIVE__', { configurable: true, value: true });
      } else {
        // A narrow desktop-class window stays in the desktop family now, so a
        // mobile browser is simulated by the phone identity, not width alone.
        Object.defineProperty(window.navigator, 'userAgent', {
          configurable: true,
          value:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
        });
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      }
      return async () =>
        act(async () => {
          const pending = [...frames.values()];
          frames.clear();
          for (const callback of pending) callback(0);
        });
    }
    it.each(['keyboard', 'button'] as const)(
      `preserves the focused ${mobilePlatform} input during %s submission`,
      async (source) => {
        const paint = setMobilePlatform();
        for (const accepted of [false, true]) {
          const acceptance = deferredBoolean();
          const textarea = await renderComposer({ onSendMessage: () => acceptance.promise });
          textarea.focus();
          await submit(source);
          expect(textarea.disabled).toBe(false);
          expect(textarea.value).toBe('');
          expect(document.activeElement).toBe(textarea.element);
          await act(async () => acceptance.resolve(accepted));
          expect(textarea.disabled).toBe(false);
          expect(textarea.value).toBe(accepted ? '' : 'focus regression draft');
          expect(document.activeElement).toBe(textarea.element);
          await paint();
          expect(document.activeElement).toBe(textarea.element);
          await paint();
          expect(document.activeElement === textarea.element).toBe(!accepted);
        }
      }
    );
    it(`keeps ${mobilePlatform} open if the user resumes editing before dismissal`, async () => {
      const paint = setMobilePlatform('default');
      const acceptance = deferredBoolean();
      const textarea = await renderComposer({ onSendMessage: () => acceptance.promise });
      textarea.focus();
      await submit('keyboard');
      expect(textarea.value).toContain('\n');
      await submit('button');
      await act(async () => acceptance.resolve(true));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
      await paint();
      await paint();
      expect(document.activeElement).toBe(textarea.element);
    });
    it(`does not dismiss a new ${mobilePlatform} session from an old accepted send`, async () => {
      const paint = setMobilePlatform();
      const acceptance = deferredBoolean();
      const textarea = await renderComposer({
        sessionId: 'dismiss-old',
        onSendMessage: () => acceptance.promise,
      });
      textarea.focus();
      await submit('keyboard');
      await act(async () => acceptance.resolve(true));
      const next = await renderComposer({
        sessionId: 'dismiss-new',
        onSendMessage: async () => true,
      });
      next.focus();
      await paint();
      await paint();
      expect(document.activeElement).toBe(next.element);
    });
    it(`does not reclaim ${mobilePlatform} focus after an explicit keyboard dismissal`, async () => {
      setMobilePlatform();
      const acceptance = deferredBoolean();
      const textarea = await renderComposer({ onSendMessage: () => acceptance.promise });
      textarea.focus();
      await submit('keyboard');
      textarea.blur();
      await act(async () => acceptance.resolve(false));
      expect(textarea.value).toBe('focus regression draft');
      expect(document.activeElement).not.toBe(textarea.element);
    });
    it(`consumes a navigation request without focusing on ${mobilePlatform}`, async () => {
      setMobilePlatform();
      let pending = true;
      const textarea = await renderComposer({
        onSendMessage: async () => true,
        claimNavigationFocus: () => {
          const claimed = pending;
          pending = false;
          return claimed;
        },
      });
      expect(pending).toBe(false);
      expect(document.activeElement).not.toBe(textarea.element);
    });
  }

  it.each(['focus', 'focus-stopped', 'focus-then-blur', 'pointer', 'window-blur'] as const)(
    'respects focus relinquished via %s while sending',
    async (gesture) => {
      const acceptance = deferredBoolean();
      const textarea = await renderComposer({ onSendMessage: () => acceptance.promise });
      textarea.focus();
      await submit('keyboard');
      document.body.tabIndex = -1;
      document.body.focus();
      document.body.removeAttribute('tabindex');
      const other = document.createElement('button');
      container!.appendChild(other);
      if (gesture === 'focus-stopped') {
        other.addEventListener('focusin', (event) => event.stopPropagation());
      }
      if (gesture.startsWith('focus')) {
        other.focus();
        if (gesture === 'focus-then-blur') other.blur();
      } else if (gesture === 'pointer') {
        other.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      } else {
        window.dispatchEvent(new Event('blur'));
      }
      await act(async () => acceptance.resolve(true));
      expect(document.activeElement).not.toBe(textarea.element);
    }
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'ignores an old completion after a session switch (return=%s, accepted=%s)',
    async (returnToA, accepted) => {
      const oldAcceptance = deferredBoolean();
      const newAcceptance = deferredBoolean();
      const sessionA = `switch-a-${++nextSession}`;
      let textarea = await renderComposer({
        sessionId: sessionA,
        onSendMessage: () => oldAcceptance.promise,
      });
      textarea.focus();
      await submit('keyboard');
      textarea = await renderComposer({
        sessionId: `switch-b-${nextSession}`,
        onSendMessage: () => newAcceptance.promise,
      });
      if (returnToA)
        textarea = await renderComposer({
          sessionId: sessionA,
          onSendMessage: () => newAcceptance.promise,
        });
      expect(textarea.disabled).toBe(false);
      const newDraft = textarea.value;
      await act(async () => oldAcceptance.resolve(accepted));
      expect(textarea.value).toBe(newDraft);
      expect(document.activeElement).not.toBe(textarea.element);
      textarea.focus();
      await submit('keyboard');
      expect(textarea.disabled).toBe(true);
      document.body.tabIndex = -1;
      document.body.focus();
      document.body.removeAttribute('tabindex');
      await act(async () => newAcceptance.resolve(false));
      expect(textarea.disabled).toBe(false);
      expect(textarea.value).toBe(newDraft);
      expect(document.activeElement).toBe(textarea.element);
    }
  );

  it('does not let an old completion enable another session pending submission', async () => {
    const first = deferredBoolean();
    const second = deferredBoolean();
    await renderComposer({ onSendMessage: () => first.promise });
    await submit('keyboard');
    const textarea = await renderComposer({ onSendMessage: () => second.promise });
    await submit('keyboard');
    await act(async () => first.resolve(false));
    expect(textarea.disabled).toBe(true);
    expect(textarea.value).toBe('');
    await act(async () => second.resolve(false));
    expect(textarea.disabled).toBe(false);
    expect(textarea.value).toBe('focus regression draft');
  });

  it('does not focus an archived composer or replay focus after restoring it', async () => {
    const acceptance = deferredBoolean();
    const props = {
      sessionId: `archived-${++nextSession}`,
      onSendMessage: () => acceptance.promise,
    };
    const textarea = await renderComposer(props);
    textarea.focus();
    await submit('keyboard');
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute('tabindex');
    await renderComposer({ ...props, isArchived: true });
    await act(async () => acceptance.resolve(false));
    expect(document.activeElement).not.toBe(textarea.element);
    await renderComposer(props);
    expect(document.activeElement).not.toBe(textarea.element);
  });
  it('accepts an attachment-only draft once when Enter repeats before React commits', async () => {
    const acceptance = deferredBoolean();
    const submitted: SessionInputBlock[][] = [];
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const textarea = await renderComposer({
      composerRef,
      onSendMessage: (blocks) => {
        submitted.push(blocks);
        return acceptance.promise;
      },
    });
    const comment = {
      source: 'lody' as const,
      path: 'src/example.ts',
      lineNumber: 1,
      side: 'additions' as const,
      commentBody: 'Synthetic review comment',
      authorName: 'Reviewer',
    };
    await act(async () => {
      composerRef.current!.setInputText('');
      composerRef.current!.addCommentReference(comment);
    });
    await act(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        textarea.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        );
      }
    });
    expect(submitted).toEqual([[{ type: 'comment_reference', ...comment }]]);
    await act(async () => acceptance.resolve(false));
    expect(container!.textContent).toContain('Synthetic review comment');
  });

  /** jsdom has no ClipboardEvent, and React only reads `clipboardData`. */
  function createPasteEvent(text: string, files: File[] = []) {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        getData: (type: string) => (type === 'text/plain' ? text : ''),
        items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
        files,
      },
    });
    return event;
  }

  function readBlobAsText(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error ?? new Error('Unable to read blob'));
      reader.readAsText(blob);
    });
  }

  it('leaves a rich-text paste to the browser instead of attaching its bitmap', async () => {
    const textarea = await renderComposer({ onSendMessage: async () => true });
    // A Word or PowerPoint copy carries a picture of the selection beside the
    // text; consuming the paste for that picture dropped the text entirely.
    const event = createPasteEvent('Quarterly plan', [
      new File(['png'], 'image.png', { type: 'image/png' }),
    ]);

    await act(async () => {
      textarea.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(textarea.value).toBe('focus regression draft');
  });

  describe('oversize pastes', () => {
    let errorToast: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      errorToast = vi.spyOn(toast, 'error').mockImplementation(() => 'toast');
    });

    afterEach(() => {
      errorToast.mockRestore();
    });

    it.each(['a', '日'])('turns 50,000 %s characters into a text attachment', async (character) => {
      const pastedText = character.repeat(50_000);
      const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
      const textarea = await renderComposer({
        overrides: { initialInputText: '' },
        onSendMessage: async (...args) => {
          submissions.push(args);
          return true;
        },
      });
      const event = createPasteEvent(pastedText);

      await act(async () => {
        textarea.dispatchEvent(event);
      });

      expect(event.defaultPrevented).toBe(true);
      expect(textarea.value).toBe('');
      expect(container!.textContent).toContain('pasted-text.txt');
      expect(errorToast).not.toHaveBeenCalled();

      await submit('keyboard');

      const [blocks, , options] = submissions[0]!;
      const attachment = options?.attachments?.[0];
      expect(attachment).toMatchObject({
        kind: 'file',
        name: 'pasted-text.txt',
        mimeType: 'text/plain',
      });
      expect(attachment?.source?.size).toBe(new TextEncoder().encode(pastedText).length);
      expect(attachment?.source ? await readBlobAsText(attachment.source) : undefined).toBe(
        pastedText
      );
      expect(queueTask(blocks, options?.attachments)).toBe('pasted-text.txt');
    });

    it('merges the generated file with real clipboard files', async () => {
      const pastedText = 'a'.repeat(PASTED_TEXT_FILE_MIN_CHAR_COUNT + 1);
      const submissions: Parameters<SessionChatInputAreaProps['onSendMessage']>[] = [];
      const textarea = await renderComposer({
        onSendMessage: async (...args) => {
          submissions.push(args);
          return true;
        },
      });
      const event = createPasteEvent(pastedText, [
        new File(['notes'], 'notes.txt', { type: 'text/plain' }),
        new File(['rendered image'], 'image.png', { type: 'image/png' }),
      ]);

      await act(async () => {
        textarea.dispatchEvent(event);
      });
      await submit('keyboard');

      expect(submissions[0]?.[2]?.attachments?.map(({ name }) => name)).toEqual([
        'pasted-text.txt',
        'notes.txt',
      ]);
      expect(errorToast).not.toHaveBeenCalled();
    });
  });

  it('retires focus ownership when a pending composer unmounts', async () => {
    const acceptance = deferredBoolean();
    const textarea = await renderComposer({ onSendMessage: () => acceptance.promise });
    textarea.focus();
    await submit('keyboard');
    await act(async () => root!.unmount());
    root = null;
    const other = document.createElement('input');
    container!.appendChild(other);
    other.focus();
    await act(async () => acceptance.resolve(true));
    expect(document.activeElement).toBe(other);
    expect(textarea.element.isConnected).toBe(false);
  });
  it('retains a newer cached draft when an old send completes after leaving again', async () => {
    const acceptance = deferredBoolean();
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const sessionA = `draft-owner-${++nextSession}`;
    setSessionChatInputTextDraft(sessionA as SessionMeta['id'], 'original draft');
    const props = { sessionId: sessionA, composerRef, onSendMessage: () => acceptance.promise };
    await renderComposer(props);
    await submit('keyboard');
    await renderComposer({ onSendMessage: async () => true });
    await renderComposer(props);
    await act(async () => composerRef.current!.setInputText('newer unsent draft'));
    await renderComposer({ onSendMessage: async () => true });
    await act(async () => acceptance.resolve(true));
    const textarea = await renderComposer(props);
    expect(textarea.value).toBe('newer unsent draft');
  });

  describe('message history recall', () => {
    const userTurn = (id: string, text: string, extra: Partial<SessionHistory> = {}) =>
      ({
        id,
        role: 'user',
        author: { v: 1, kind: 'human', userId: 'user-1' },
        timestamp: '2026-11-22T00:00:00.000Z',
        items: text ? [{ type: 'text', text }] : [{ type: 'image', text: undefined }],
        ...extra,
      }) as unknown as SessionHistory;
    const assistantTurn = (id: string, text: string) =>
      ({
        id,
        role: 'assistant',
        timestamp: '2026-11-22T00:00:00.000Z',
        finished: true,
        items: [{ type: 'text', text }],
      }) as unknown as SessionHistory;
    const HISTORY: SessionHistory[] = [
      userTurn('u1', 'first question'),
      assistantTurn('a1', 'first answer'),
      userTurn('u2', 'second\nmultiline question'),
      assistantTurn('a2', 'second answer'),
      userTurn('u3', ''),
      userTurn('u4', 'delegated prompt', {
        author: { v: 1, kind: 'agent' } as unknown as SessionHistory['author'],
      }),
      assistantTurn('a3', 'third answer'),
      userTurn('u5', 'latest question'),
      assistantTurn('a5', 'latest answer'),
    ];
    const historyView = (history: readonly SessionHistory[] = HISTORY) =>
      createConversationViewFromHistory({
        sessionId: 'recall-session' as SessionMeta['id'],
        getHistory: () => history,
        subscribe: () => () => undefined,
      });
    const press = async (
      composer: ComposerTestHandle,
      key: string,
      init: KeyboardEventInit = {}
    ): Promise<KeyboardEvent> => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
      await act(async () => {
        composer.dispatchEvent(event);
      });
      return event;
    };
    const renderRecall = (
      messageHistory: ConversationView = historyView(),
      initialInputText = ''
    ) =>
      renderComposer({
        sessionId: `recall-${++nextSession}`,
        onSendMessage: async () => true,
        overrides: { initialInputText, messageHistory },
      });

    it('steps through sent text from an empty composer with the caret kept at the end', async () => {
      const composer = await renderRecall();
      composer.focus();

      const first = await press(composer, 'ArrowUp');
      expect(first.defaultPrevented).toBe(true);
      expect(composer.value).toBe('latest question');
      expect(composer.selectionStart).toBe('latest question'.length);

      // Attachment-only and agent-authored turns have no text of the user's to recall.
      expect((await press(composer, 'ArrowUp')).defaultPrevented).toBe(true);
      expect(composer.value).toBe('second\nmultiline question');
      expect(composer.selectionStart).toBe('second\nmultiline question'.length);

      await press(composer, 'ArrowUp');
      expect(composer.value).toBe('first question');
      // The oldest message stays put rather than handing the key to the editor.
      expect((await press(composer, 'ArrowUp')).defaultPrevented).toBe(true);
      expect(composer.value).toBe('first question');

      expect((await press(composer, 'ArrowDown')).defaultPrevented).toBe(true);
      expect(composer.value).toBe('second\nmultiline question');
      expect(composer.selectionEnd).toBe('second\nmultiline question'.length);
      await press(composer, 'ArrowDown');
      expect(composer.value).toBe('latest question');
      await press(composer, 'ArrowDown');
      expect(composer.value).toBe('');
      // Past the newest message the composer is an ordinary empty one again.
      expect((await press(composer, 'ArrowDown')).defaultPrevented).toBe(false);
    });

    it('leaves arrow keys to the editor when the composer already holds a draft', async () => {
      const composer = await renderRecall(historyView(), 'my own draft');
      composer.focus();
      const event = await press(composer, 'ArrowUp');
      expect(event.defaultPrevented).toBe(false);
      expect(composer.value).toBe('my own draft');
    });

    it('does not start recall on a modified arrow key', async () => {
      const composer = await renderRecall();
      composer.focus();
      expect((await press(composer, 'ArrowUp', { shiftKey: true })).defaultPrevented).toBe(false);
      expect((await press(composer, 'ArrowUp', { altKey: true })).defaultPrevented).toBe(false);
      expect(composer.value).toBe('');
    });

    it('returns to editing once the user types, keeping the edited text as the draft', async () => {
      const composer = await renderRecall();
      composer.focus();
      await press(composer, 'ArrowUp');
      composer.type(' again');
      expect(composer.value).toBe('latest question again');
      expect((await press(composer, 'ArrowUp')).defaultPrevented).toBe(false);
      expect(composer.value).toBe('latest question again');
    });

    it('returns to editing on a horizontal caret move', async () => {
      const composer = await renderRecall();
      composer.focus();
      await press(composer, 'ArrowUp');
      await press(composer, 'ArrowLeft');
      expect((await press(composer, 'ArrowUp')).defaultPrevented).toBe(false);
      expect(composer.value).toBe('latest question');
    });

    it('returns to editing when the user clicks into the text', async () => {
      const composer = await renderRecall();
      composer.focus();
      await press(composer, 'ArrowUp');
      await act(async () => {
        composer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      });
      expect((await press(composer, 'ArrowUp')).defaultPrevented).toBe(false);
      expect(composer.value).toBe('latest question');
    });

    const lazyHistoryView = () => {
      const base = historyView();
      const loaded = new Set<number>([7, 8]);
      const load = { finish: () => undefined as void };
      const view: ConversationView = {
        ...base,
        get turnCount() {
          return base.turnCount;
        },
        isHydrated: (i) => loaded.has(i),
        turn: (i) => (loaded.has(i) ? base.turn(i) : undefined),
        acquireRange: (from, to) => ({
          ready: new Promise<void>((resolve) => {
            load.finish = () => {
              for (let i = from; i < to; i += 1) loaded.add(i);
              resolve();
            };
          }),
          release: () => undefined,
        }),
      };
      return { view, load };
    };

    it('loads an older message that is not hydrated yet before showing it', async () => {
      const { view, load } = lazyHistoryView();
      const composer = await renderRecall(view);
      composer.focus();
      await press(composer, 'ArrowUp');
      expect(composer.value).toBe('latest question');
      expect((await press(composer, 'ArrowUp')).defaultPrevented).toBe(true);
      expect(composer.value).toBe('latest question');
      await act(async () => load.finish());
      expect(composer.value).toBe('second\nmultiline question');
      expect(composer.selectionStart).toBe('second\nmultiline question'.length);
    });

    it('keeps text that reaches the composer while an older message is loading', async () => {
      const { view, load } = lazyHistoryView();
      const composerRef = createRef<SessionChatInputAreaHandle>();
      const composer = await renderComposer({
        sessionId: `recall-${++nextSession}`,
        composerRef,
        onSendMessage: async () => true,
        overrides: { initialInputText: '', messageHistory: view },
      });
      composer.focus();
      await press(composer, 'ArrowUp');
      await press(composer, 'ArrowUp');
      await act(async () => composerRef.current!.setInputText('set from elsewhere'));
      await act(async () => load.finish());
      expect(composer.value).toBe('set from elsewhere');
    });

    it('stops message recall at loadedFrom instead of walking unloaded sentinel slots', async () => {
      const base = historyView();
      const loadedFrom = 5;
      const hydrated = new Set<number>([8]);
      const probed: number[] = [];
      const acquired: Array<[number, number]> = [];
      const pagedView: ConversationView = {
        ...base,
        get turnCount() {
          return base.turnCount;
        },
        get loadedFrom() {
          return loadedFrom;
        },
        get hasMoreOlder() {
          return true;
        },
        index: (i) => {
          probed.push(i);
          if (i < loadedFrom) {
            return {
              id: `__unloaded__:${i}`,
              role: 'user',
              timestamp: '',
              itemCount: 0,
            };
          }
          return base.index(i);
        },
        isHydrated: (i) => hydrated.has(i),
        turn: (i) => (hydrated.has(i) ? base.turn(i) : undefined),
        acquireRange: (from, to) => {
          acquired.push([from, to]);
          for (let i = from; i < to; i += 1) hydrated.add(i);
          return { ready: Promise.resolve(), release: () => undefined };
        },
      };
      const composer = await renderRecall(pagedView);
      composer.focus();

      expect((await press(composer, 'ArrowUp')).defaultPrevented).toBe(true);
      expect(composer.value).toBe('latest question');
      expect(acquired).toEqual([[loadedFrom, 8]]);
      expect((await press(composer, 'ArrowUp')).defaultPrevented).toBe(true);
      expect(composer.value).toBe('latest question');
      expect(probed.every((i) => i >= loadedFrom)).toBe(true);
      expect(acquired.every(([from]) => from >= loadedFrom)).toBe(true);

      const tailOnlyAssistant: ConversationView = {
        ...pagedView,
        get loadedFrom() {
          return 8;
        },
      };
      probed.length = 0;
      const emptyComposer = await renderRecall(tailOnlyAssistant);
      emptyComposer.focus();
      expect((await press(emptyComposer, 'ArrowUp')).defaultPrevented).toBe(true);
      expect(emptyComposer.value).toBe('');
      expect(probed.every((i) => i >= 8)).toBe(true);
    });
  });

  it('restores a failed pending send into the composer, allows removing the broken image, and resends without re-uploading ready images', async () => {
    const sessionId = 'session-restore-failed' as SessionId;
    clearSessionChatInputDrafts(sessionId);
    const sent: Array<{
      blocks: SessionInputBlock[];
      attachmentsCount: number;
    }> = [];
    const composerRef = createRef<SessionChatInputAreaHandle>();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(SessionChatInputArea, {
          ref: composerRef,
          session: {
            id: sessionId,
            machineId: 'machine-1' as never,
            userId: 'user-1',
            status: { type: 'idle' },
            isArchived: false,
            createdAt: '2026-09-15T00:00:00.000Z',
            cliType: 'claude',
            agentType: 'claude-code',
            agentConfigId: 'agent-1',
          },
          isDark: false,
          isEmptyConversation: false,
          selectedModeId: null,
          selectedModelId: null,
          modeOptions: [],
          modelOptions: [],
          configOptionSelectors: [],
          configOptionValues: {},
          onModeChange: () => undefined,
          onModelChange: () => undefined,
          onConfigOptionChange: () => undefined,
          onSendMessage: async (blocks, _role, options) => {
            sent.push({
              blocks,
              attachmentsCount: options?.attachments?.length ?? 0,
            });
            return true;
          },
          onStop: () => undefined,
        })
      );
    });

    const okFile = new File(['ok'], 'ok.png', { type: 'image/png' });
    const badFile = new File(['bad'], 'broken.png', { type: 'image/png' });
    let restored = false;
    await act(async () => {
      restored = composerRef.current!.restorePendingSendDraft({
        text: 'Inspect this screenshot',
        mentions: [],
        images: [
          {
            localId: 'img-ok',
            previewUrl: 'blob:ok',
            ownsPreviewUrl: true,
            file: okFile,
            source: 'restored',
            status: 'uploaded',
            progress: 100,
            uploaded: {
              imageId: 'uploaded-img-1',
              mimeType: 'image/png',
              fileName: 'ok.png',
              sizeBytes: 2,
            },
          },
          {
            localId: 'img-broken',
            previewUrl: 'blob:broken',
            ownsPreviewUrl: true,
            file: badFile,
            source: 'restored',
            status: 'failed',
            progress: 0,
            error: 'Upload failed',
          },
        ],
        files: [],
        commentReferences: [],
        visualAnnotationReferences: [],
      });
    });

    expect(restored).toBe(true);
    const composer = composerIn(container);
    expect(composer.value).toBe('Inspect this screenshot');
    expect(container.querySelectorAll('img[alt="ok.png"]')).toHaveLength(1);
    expect(container.querySelectorAll('img[alt="broken.png"]')).toHaveLength(1);
    expect(container.querySelectorAll('button[aria-label="Retry upload"]')).toHaveLength(1);

    // Remove the failed image (second remove button) and resend.
    const removeButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove image"]')
    );
    expect(removeButtons).toHaveLength(2);
    await act(async () => {
      removeButtons[1]!.click();
    });
    expect(container.querySelectorAll('img[alt="broken.png"]')).toHaveLength(0);
    expect(container.querySelectorAll('img[alt="ok.png"]')).toHaveLength(1);

    const sendButton = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    await act(async () => {
      sendButton.click();
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.attachmentsCount).toBe(0);
    expect(sent[0]!.blocks).toEqual([
      {
        type: 'image',
        imageId: 'uploaded-img-1',
        mimeType: 'image/png',
        fileName: 'ok.png',
        sizeBytes: 2,
      },
      { type: 'text', text: 'Inspect this screenshot' },
    ]);
  });

  it('keeps a compact Stop action beside Send when drafting while busy and labels busy routes', async () => {
    const onStop = vi.fn();
    const sessionId = `busy-controls-${++nextSession}`;
    const textarea = await renderComposer({
      sessionId,
      overrides: {
        initialInputText: '',
        isAgentBusy: true,
        canStopAgent: true,
        busySubmitRoute: 'queue',
        canInvertBusySubmit: true,
        onStop,
      },
    });
    // Empty draft: primary action is Stop.
    const emptyStop = container!.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]')!;
    expect(emptyStop).not.toBeNull();
    expect(container!.querySelector('[data-testid="composer-send"]')).toBeNull();

    // Typing a follow-up draft keeps Stop available alongside the route-labeled Send button.
    await act(async () => {
      textarea.edit('Follow-up question');
    });
    const compactStop = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-stop"]'
    )!;
    const queueSend = container!.querySelector<HTMLButtonElement>('[data-testid="composer-send"]')!;
    expect(compactStop).not.toBeNull();
    expect(queueSend).not.toBeNull();
    expect(queueSend.getAttribute('aria-label')).toBe('Queue message');
    expect(queueSend.getAttribute('data-busy-route')).toBe('queue');

    await act(async () => compactStop.click());
    expect(onStop).toHaveBeenCalledTimes(1);

    // Stopping feedback disables Stop and updates its accessible label.
    await renderComposer({
      sessionId,
      overrides: {
        initialInputText: '',
        isAgentBusy: true,
        canStopAgent: true,
        isStoppingAgent: true,
        busySubmitRoute: 'guide',
        canInvertBusySubmit: true,
        onStop,
      },
    });
    const stoppingButton = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-stop"]'
    )!;
    expect(stoppingButton.disabled).toBe(true);
    expect(stoppingButton.getAttribute('aria-busy')).toBe('true');
    expect(stoppingButton.getAttribute('aria-label')).toBe('Stopping…');
    expect(
      container!.querySelector('[data-testid="composer-send"]')?.getAttribute('aria-label')
    ).toBe('Steer response');
  });

  it('preserves comment and visual annotation references across composer unmount and remount', async () => {
    const sessionId = `ref-cache-${++nextSession}`;
    const composerRef = createRef<SessionChatInputAreaHandle>();
    const submitted: SessionInputBlock[][] = [];
    await renderComposer({
      sessionId,
      composerRef,
      overrides: { initialInputText: '' },
      onSendMessage: async (blocks) => {
        submitted.push(blocks);
        return true;
      },
    });
    await act(async () => {
      composerRef.current!.addCommentReference({
        source: 'lody',
        path: 'src/app.ts',
        lineNumber: 10,
        side: 'additions',
        commentBody: 'check null',
        authorName: 'Reviewer',
      });
      composerRef.current!.addVisualAnnotationReference({
        source: 'visual_annotation',
        commentId: 'ann-1',
        body: 'Align button',
        anchor: {
          version: 1,
          page: {
            url: 'http://localhost:3000/',
            pathname: '/',
            viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
          },
          click: {
            clientX: 10,
            clientY: 10,
            pageX: 10,
            pageY: 10,
            viewportXRatio: 0.1,
            viewportYRatio: 0.1,
          },
          target: {
            tag: 'button',
            selector: 'button.primary',
            rectRatio: { x: 0.1, y: 0.1, width: 0.1, height: 0.05 },
          },
          context: { nearbyText: ['Align button'] },
        },
      });
    });

    // Simulate permission prompt temporarily unmounting the composer.
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;

    await renderComposer({
      sessionId,
      overrides: { initialInputText: '' },
      onSendMessage: async (blocks) => {
        submitted.push(blocks);
        return true;
      },
    });
    const sendButton = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-send"]'
    )!;
    expect(sendButton.disabled).toBe(false);
    await act(async () => sendButton.click());
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'comment_reference', path: 'src/app.ts', lineNumber: 10 }),
        expect.objectContaining({ type: 'visual_annotation_reference', commentId: 'ann-1' }),
      ])
    );
  });
});
