// @vitest-environment jsdom
import type { SessionSharingState } from '../src/lib/session-sharing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LocalProjectMeta,
  MachineId,
  SessionId,
  SessionMeta,
  SessionStatus,
} from '@lody/shared';

import { LocalProjectItem } from '../src/components/loro-app-sidebar';
import type { SidebarPinSectionMenu } from '../src/components/pin-section-menu';
import { SessionList, type SessionListRow } from '../src/components/session-list';
import { initI18n } from '../src/i18n';
import { clearSessionMentionDrag } from '../src/lib/session-mention-drag';
import { Tooltip } from '@lody/ui/tooltip';

// Under `act`, React drains effects and scheduled work before each call returns,
// so nothing is left to run after the jsdom environment is torn down.
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// A project hosted on a machine a teammate shared with the workspace. The row
// must behave exactly like one on this user's own device: clicking it steers the
// chat landing to that machine + project, and the new-chat button is offered.
const machineId = 'machine-teammate' as MachineId;
const project = {
  id: 'project-shared',
  name: 'Lody',
  rootPath: '/workspace/lody',
} as LocalProjectMeta;

const NO_LIVE_STATUSES: ReadonlyMap<string, SessionStatus> = new Map();

function localSession(id: string, fields: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: id as SessionId,
    machineId,
    createdAt: '2026-09-17T00:00:00.000Z',
    lastMessageAt: 10,
    lastReadAt: 10,
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'codex',
    title: id,
    ...fields,
  } as SessionMeta;
}

describe('sidebar local project row', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  function render(options: {
    onNavigateProject: (machineId: MachineId, localProjectId: string) => void;
    onNewChatInProject: (machineId: MachineId, localProjectId: string) => void;
    removalState?: 'waiting_for_device' | 'removing' | null;
    sessions?: SessionMeta[];
    revealedRows?: number;
    onShowMore?: (groupKey: string) => void;
    onShowLess?: (groupKey: string) => void;
    collapsed?: boolean;
    liveSessionStatuses?: ReadonlyMap<string, SessionStatus>;
    sessionSharingById?: Map<string, SessionSharingState>;
    onRenameSession?: (id: string, title: string) => void;
    pinSectionMenu?: SidebarPinSectionMenu;
    followingSessionIds?: ReadonlySet<string>;
  }) {
    act(() => {
      root?.render(
        <Tooltip.Provider>
          <LocalProjectItem
            machineId={machineId}
            machineName="Teammate's Mac"
            project={project}
            // Removal stays owner-only; navigation does not depend on it.
            canRemoveProject={false}
            removalState={options.removalState ?? null}
            collapsed={options.collapsed ?? false}
            revealedRows={options.revealedRows ?? 0}
            isSelected={false}
            sessionsForProject={options.sessions ?? []}
            childSessionsByParent={new Map()}
            liveSessionStatuses={options.liveSessionStatuses ?? NO_LIVE_STATUSES}
            formattedPath={project.rootPath}
            defaultSessionTitle="New session"
            selectedSessionId={null}
            removeProjectLabel="Remove folder"
            newChatLabel="New chat"
            archiveTooltipLabel="Archive session"
            archiveActionLabel="Archive"
            archiveConfirmLabel="Confirm"
            isMobile={false}
            toggleLabel="Toggle"
            onNavigateProject={options.onNavigateProject}
            onNewChatInProject={options.onNewChatInProject}
            onNavigateSession={() => undefined}
            onArchive={() => undefined}
            onRenameSession={options.onRenameSession}
            pinSectionMenu={options.pinSectionMenu}
            followingSessionIds={options.followingSessionIds}
            sessionSharingById={options.sessionSharingById}
            collapsedOpenedBySessionIds={{}}
            onToggleOpenedBySessions={() => undefined}
            onToggleCollapsed={() => undefined}
            onShowMore={options.onShowMore ?? (() => undefined)}
            onShowLess={options.onShowLess ?? (() => undefined)}
            onRequestRemoval={() => undefined}
          />
        </Tooltip.Provider>
      );
    });
    return container?.querySelector<HTMLElement>(`[data-id="project:${machineId}:${project.id}"]`);
  }

  it('hides management and inline archive controls for a read-only local conversation', async () => {
    const id = 'read-only-local';
    render({
      onNavigateProject: () => {},
      onNewChatInProject: () => {},
      sessions: [localSession(id)],
      onRenameSession: () => {
        throw new Error('rename must stay hidden');
      },
      sessionSharingById: new Map([
        [
          id,
          {
            visibility: 'team',
            access: 'read',
            canManage: false,
            machineId,
            localProjectId: project.id,
            machineName: null,
            projectName: null,
          },
        ],
      ]),
    });
    const row = container!.querySelector(`[data-sidebar-session-id="${id}"]`)!;
    expect(row).not.toBeNull();
    expect(row.querySelector('[aria-label="Archive session"]')).toBeNull();
    await act(async () =>
      row.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
      )
    );
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].some((item) =>
        /Rename|Archive|Delete/.test(item.textContent ?? '')
      )
    ).toBe(false);
  });

  it('offers a row its parent places no section of its own', async () => {
    render({
      onNavigateProject: () => {},
      onNewChatInProject: () => {},
      sessions: [localSession('following-local')],
      followingSessionIds: new Set(['following-local']),
      pinSectionMenu: {
        sections: [{ id: null, name: 'Pinned' }],
        currentSectionId: undefined,
        onMove: vi.fn(),
        labels: { moveToSection: 'Move to Section', newSection: 'New Section…' },
      },
    });
    await act(async () => {
      container!
        .querySelector('[data-sidebar-session-id="following-local"]')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const menu = document.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu!.textContent).not.toContain('Move to Section');
  });

  it('exposes Move to Section on local project rows via right-click and More, and hides it for read-only snoozed rows', async () => {
    const onMove = vi.fn();
    const onCreate = vi.fn();
    const pinSectionMenu: SidebarPinSectionMenu = {
      sections: [
        { id: null, name: 'Pinned' },
        { id: 'ops', name: 'Ops' },
      ],
      currentSectionId: undefined,
      onMove,
      onCreate,
      labels: { moveToSection: 'Move to Section', newSection: 'New Section…' },
    };
    render({
      onNavigateProject: () => {},
      onNewChatInProject: () => {},
      sessions: [
        localSession('active-local'),
        localSession('ro-snoozed-local', { snoozedUntil: Date.now() + 3_600_000 }),
      ],
      pinSectionMenu,
      sessionSharingById: new Map([
        [
          'ro-snoozed-local',
          {
            visibility: 'team',
            access: 'read',
            canManage: false,
            machineId,
            localProjectId: project.id,
            machineName: null,
            projectName: null,
          },
        ],
      ]),
    });

    const activeRow = container!.querySelector('[data-sidebar-session-id="active-local"]')!;
    await act(async () => {
      activeRow.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
      );
    });
    await act(async () => {
      const trigger = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent === 'Move to Section'
      );
      expect(trigger).toBeDefined();
      trigger!.click();
    });
    await act(async () => {
      const ops = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent === 'Ops'
      );
      expect(ops).toBeDefined();
      ops!.click();
    });
    expect(onMove).toHaveBeenCalledWith('active-local', 'ops');

    const moreButton = activeRow.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]'
    )!;
    await act(async () => moreButton.click());
    await act(async () => {
      const trigger = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent === 'Move to Section'
      );
      expect(trigger).toBeDefined();
      trigger!.click();
    });
    await act(async () => {
      const create = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent === 'New Section…'
      );
      expect(create).toBeDefined();
      create!.click();
    });
    expect(onCreate).toHaveBeenCalledWith('active-local');

    const snoozedRow = container!.querySelector('[data-sidebar-session-id="ro-snoozed-local"]')!;
    await act(async () => {
      snoozedRow.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
      );
    });
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].some(
        (item) => item.textContent === 'Move to Section'
      )
    ).toBe(false);
  });

  it('activates the project on the landing and offers a new chat for a shared machine', () => {
    const onNavigateProject = vi.fn();
    const onNewChatInProject = vi.fn();
    const row = render({ onNavigateProject, onNewChatInProject });

    expect(row?.getAttribute('role')).toBe('button');
    expect(row?.getAttribute('aria-disabled')).toBeNull();

    act(() => row?.click());
    expect(onNavigateProject).toHaveBeenCalledWith(machineId, project.id);

    const newChatButton = row?.querySelector<HTMLButtonElement>('button[aria-label="New chat"]');
    expect(newChatButton).toBeInstanceOf(HTMLButtonElement);
    act(() => newChatButton?.click());
    expect(onNewChatInProject).toHaveBeenCalledWith(machineId, project.id);
    // Starting a fresh chat must not double as a plain row activation.
    expect(onNavigateProject).toHaveBeenCalledTimes(1);
  });

  it('goes inert while the project is being removed', () => {
    const onNavigateProject = vi.fn();
    const onNewChatInProject = vi.fn();
    const row = render({ onNavigateProject, onNewChatInProject, removalState: 'removing' });

    expect(row?.getAttribute('role')).toBeNull();
    expect(row?.getAttribute('aria-disabled')).toBe('true');

    act(() => row?.click());
    expect(onNavigateProject).not.toHaveBeenCalled();
    expect(row?.querySelector('button[aria-label="New chat"]')).toBeNull();
  });

  it('previews five sessions and reveals the project history one page at a time', () => {
    const sessions: SessionMeta[] = Array.from({ length: 12 }, (_, index) => ({
      id: `session-${index}` as SessionId,
      machineId,
      createdAt: '2026-09-17T00:00:00.000Z',
      lastMessageAt: 12 - index,
      userId: 'user-1',
      cliType: 'builtin',
      agentType: 'codex',
      title: `Session ${index}`,
    }));
    const onShowMore = vi.fn();
    const onShowLess = vi.fn();
    const groupKey = 'local-project:machine-teammate:project-shared';
    const baseOptions = {
      onNavigateProject: vi.fn(),
      onNewChatInProject: vi.fn(),
      sessions,
      onShowMore,
      onShowLess,
    };

    render(baseOptions);
    expect(container?.querySelectorAll('[data-sidebar-session-id]')).toHaveLength(5);
    const showMore = container?.querySelector<HTMLButtonElement>(
      `[data-sidebar-show-more="${groupKey}"]`
    );
    expect(showMore?.textContent).toBe('Show more');
    expect(container?.querySelector('[data-sidebar-show-less]')).toBeNull();

    act(() => showMore?.click());
    expect(onShowMore).toHaveBeenCalledWith(groupKey);

    render({ ...baseOptions, revealedRows: 5 });
    expect(container?.querySelectorAll('[data-sidebar-session-id]')).toHaveLength(10);
    expect(container?.querySelector('[data-sidebar-show-more]')).not.toBeNull();
    const showLess = container?.querySelector<HTMLButtonElement>(
      `[data-sidebar-show-less="${groupKey}"]`
    );
    expect(showLess?.textContent).toBe('Show less');

    act(() => showLess?.click());
    expect(onShowLess).toHaveBeenCalledWith(groupKey);

    render({ ...baseOptions, revealedRows: 10 });
    expect(container?.querySelectorAll('[data-sidebar-session-id]')).toHaveLength(12);
    expect(container?.querySelector('[data-sidebar-show-more]')).toBeNull();
    expect(container?.querySelector('[data-sidebar-show-less]')?.textContent).toBe('Show less');
  });

  it('keeps the status of the Sessions a folded project hides on its header', () => {
    const sessions = [
      localSession('waiting'),
      localSession('running'),
      localSession('finished', { lastMessageAt: 20, lastReadAt: 10 }),
      localSession('idle'),
    ];
    const liveSessionStatuses = new Map<string, SessionStatus>([
      ['waiting', { type: 'requestPermission' }],
      ['running', { type: 'running' }],
    ]);
    const base = {
      onNavigateProject: vi.fn(),
      onNewChatInProject: vi.fn(),
      sessions,
      liveSessionStatuses,
    };

    // Expanded: the rows carry their own marks; the header adds nothing.
    let row = render({ ...base, collapsed: false });
    expect(row?.querySelector('[data-sidebar-group-activity]')).toBeNull();
    expect(container?.querySelectorAll('[data-sidebar-session-id]')).toHaveLength(4);

    // Folded: one mark at the header's trailing edge, by the rows' own priority —
    // a Session waiting on the user outranks the running and unread ones.
    row = render({ ...base, collapsed: true });
    expect(container?.querySelectorAll('[data-sidebar-session-id]')).toHaveLength(0);
    const mark = row?.querySelector('[data-sidebar-group-activity]');
    expect(mark?.querySelectorAll('[data-session-row-indicator]')).toHaveLength(1);
    expect(mark?.querySelector('.lucide-hand')).not.toBeNull();
    // The counts are one hover (or one screen-reader announcement) away.
    expect(row?.getAttribute('aria-label')).toBe(
      "Lody · Teammate's Mac · /workspace/lody · 1 waiting for approval · 1 working · 1 unread"
    );

    // The permission is answered: the running Sessions now lead.
    row = render({
      ...base,
      collapsed: true,
      liveSessionStatuses: new Map<string, SessionStatus>([
        ['waiting', { type: 'running' }],
        ['running', { type: 'running' }],
      ]),
    });
    expect(row?.querySelector('[data-sidebar-group-activity] [data-working-grid]')).not.toBeNull();
    expect(row?.getAttribute('aria-label')).toContain('2 working · 1 unread');

    // Both finish with new output: the folded header rests on the unread dot
    // (jsdom has no Web Animations, so the done transition completes at once).
    row = render({
      ...base,
      sessions: [
        localSession('waiting', { lastMessageAt: 30, lastReadAt: 10 }),
        localSession('running', { lastMessageAt: 30, lastReadAt: 10 }),
        localSession('finished', { lastMessageAt: 20, lastReadAt: 10 }),
        localSession('idle'),
      ],
      collapsed: true,
      liveSessionStatuses: NO_LIVE_STATUSES,
    });
    expect(row?.querySelector('[data-sidebar-group-activity] [data-working-grid]')).toBeNull();
    expect(
      row?.querySelector('[data-sidebar-group-activity] [data-session-unread-dot]')
    ).not.toBeNull();
    expect(row?.getAttribute('aria-label')).toContain('3 unread');

    // Everything read: a folded, quiet project draws nothing.
    row = render({
      ...base,
      sessions: [localSession('idle')],
      collapsed: true,
      liveSessionStatuses: NO_LIVE_STATUSES,
    });
    expect(row?.querySelector('[data-session-row-indicator]')).toBeNull();
    expect(row?.getAttribute('aria-label')).toBe("Lody · Teammate's Mac · /workspace/lody");
  });
});

// A Project group's row is a project row: the same hover controls in the same
// places, the row itself starts a conversation, and there is no separate "+".
describe('sidebar project group row', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  const row = (sessionId: string, projectGroup: { id: string; name: string }): SessionListRow => ({
    sessionId,
    title: sessionId,
    repoFullName: 'acme/web',
    branchName: '',
    latestMessageAt: '2026-10-18T00:00:00.000Z',
    addedLines: 0,
    deletedLines: 0,
    isWorking: false,
    hasUnreadMessages: false,
    isOffline: false,
    isWaitingPermission: false,
    projectGroup,
  });

  function render() {
    const handlers = {
      onNewInProjectGroup: vi.fn(),
      onOpenProjectGroupSettings: vi.fn(),
      onArchiveProjectGroupChats: vi.fn(),
      onMoveProjectGroup: vi.fn(),
    };
    act(() => {
      root?.render(
        <SessionList
          sessions={[
            row('shop-1', { id: 'shop', name: 'Shop' }),
            // A deleted group still lists its conversations under the old name.
            row('old-1', { id: 'gone', name: 'Old group' }),
          ]}
          repos={[]}
          projectGroups={[
            { projectId: 'shop', name: 'Shop', collapsed: false },
            { projectId: 'docs', name: 'Docs', collapsed: false },
          ]}
          onToggleProjectGroupCollapsed={() => undefined}
          {...handlers}
        />
      );
    });
    const groupRow = (id: string) =>
      container?.querySelector<HTMLElement>(`[data-id="group:projectGroup:${id}"]`);
    return { handlers, groupRow };
  }

  it('leaves a deleted group nothing to start, edit or move', () => {
    const { handlers, groupRow } = render();
    const old = groupRow('gone');
    expect(old).toBeInstanceOf(HTMLElement);
    expect(old?.querySelector('button[aria-label="New chat in this project"]')).toBeNull();
    expect(old?.querySelector('button[aria-label="Reorder project"]')).toBeNull();
    act(() => old?.click());
    expect(handlers.onNewInProjectGroup).not.toHaveBeenCalled();
  });
});

describe('sidebar repo row menu', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  const repoSession = (overrides: Partial<SessionListRow> = {}): SessionListRow => ({
    sessionId: 'gh-1',
    title: 'GitHub session',
    repoFullName: 'LodyAI/Lody',
    repoProvider: 'github',
    branchName: '',
    latestMessageAt: '2026-10-18T00:00:00.000Z',
    addedLines: 0,
    deletedLines: 0,
    isWorking: false,
    hasUnreadMessages: false,
    isOffline: false,
    isWaitingPermission: false,
    ...overrides,
  });

  beforeEach(async () => {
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  it('starts a new chat for GitHub and GitLab repos from the repo row menu', async () => {
    const onNavigateToNewSession = vi.fn();
    const onViewRepoPullRequests = vi.fn();

    act(() => {
      root?.render(
        <SessionList
          sessions={[
            repoSession(),
            repoSession({
              sessionId: 'gl-1',
              title: 'GitLab session',
              repoFullName: 'group/sub/app',
              repoProvider: 'gitlab',
              repoBaseUrl: 'https://gitlab.example.com',
              machineId: 'machine-1',
            }),
          ]}
          repos={[
            { repoFullName: 'LodyAI/Lody', collapsed: false },
            { repoFullName: 'group/sub/app', collapsed: false },
          ]}
          onNavigateToNewSession={onNavigateToNewSession}
          onViewRepoPullRequests={onViewRepoPullRequests}
        />
      );
    });

    const ghMore = container?.querySelector<HTMLButtonElement>(
      '[data-id="group:LodyAI/Lody"] button[aria-label="More actions"]'
    );
    expect(ghMore).toBeInstanceOf(HTMLButtonElement);
    await act(async () => ghMore?.click());

    const ghItems = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(ghItems.map((item) => item.textContent)).toEqual(['New chat', 'View Pull Requests']);
    expect(document.querySelector('[role="separator"]')).not.toBeNull();

    await act(async () => ghItems[0]?.click());
    expect(onNavigateToNewSession).toHaveBeenCalledTimes(1);
    expect(onNavigateToNewSession).toHaveBeenCalledWith({
      provider: 'github',
      repoFullName: 'LodyAI/Lody',
    });

    const glMore = container?.querySelector<HTMLButtonElement>(
      '[data-id="group:group/sub/app"] button[aria-label="More actions"]'
    );
    expect(glMore).toBeInstanceOf(HTMLButtonElement);
    await act(async () => glMore?.click());

    const glNewChat = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === 'New chat'
    );
    expect(glNewChat).toBeDefined();
    await act(async () => glNewChat?.click());
    expect(onNavigateToNewSession).toHaveBeenCalledTimes(2);
    expect(onNavigateToNewSession).toHaveBeenLastCalledWith({
      provider: 'gitlab',
      remoteRepo: {
        provider: 'gitlab',
        baseUrl: 'https://gitlab.example.com',
        repoPath: 'group/sub/app',
      },
      machineId: 'machine-1',
    });
  });

  it('keeps the repo menu reachable without a trailing separator when New chat is the only action', async () => {
    const onNavigateToNewSession = vi.fn();

    act(() => {
      root?.render(
        <SessionList
          sessions={[repoSession()]}
          repos={[{ repoFullName: 'LodyAI/Lody', collapsed: false }]}
          onNavigateToNewSession={onNavigateToNewSession}
        />
      );
    });

    const more = container?.querySelector<HTMLButtonElement>(
      '[data-id="group:LodyAI/Lody"] button[aria-label="More actions"]'
    );
    expect(more).toBeInstanceOf(HTMLButtonElement);
    await act(async () => more?.click());

    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual(['New chat']);
    expect(document.querySelector('[role="separator"]')).toBeNull();
  });

  it('offers an inline hover New chat button beside More actions without double-activating the row', () => {
    const onNavigateToNewSession = vi.fn();

    act(() => {
      root?.render(
        <SessionList
          sessions={[repoSession()]}
          repos={[{ repoFullName: 'LodyAI/Lody', collapsed: false }]}
          onNavigateToNewSession={onNavigateToNewSession}
          onViewRepoPullRequests={vi.fn()}
        />
      );
    });

    const newChatButton = container?.querySelector<HTMLButtonElement>(
      '[data-id="group:LodyAI/Lody"] button[aria-label="New chat"]'
    );
    expect(newChatButton).toBeInstanceOf(HTMLButtonElement);

    act(() => newChatButton?.click());
    expect(onNavigateToNewSession).toHaveBeenCalledTimes(1);
    expect(onNavigateToNewSession).toHaveBeenCalledWith({
      provider: 'github',
      repoFullName: 'LodyAI/Lody',
    });
  });

  it('does not let headerRow keydown hijack Enter or Space on nested repo header buttons', () => {
    const onNew = vi.fn();
    const onToggleRepoCollapsed = vi.fn();

    act(() => {
      root?.render(
        <SessionList
          sessions={[repoSession()]}
          repos={[{ repoFullName: 'LodyAI/Lody', collapsed: false }]}
          onNew={onNew}
          onToggleRepoCollapsed={onToggleRepoCollapsed}
        />
      );
    });

    const newChatButton = container?.querySelector<HTMLButtonElement>(
      '[data-id="group:LodyAI/Lody"] button[aria-label="New chat"]'
    )!;
    const enterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    const spaceEvent = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      newChatButton.dispatchEvent(enterEvent);
      newChatButton.dispatchEvent(spaceEvent);
    });

    expect(enterEvent.defaultPrevented).toBe(false);
    expect(spaceEvent.defaultPrevented).toBe(false);
    expect(onToggleRepoCollapsed).not.toHaveBeenCalled();
  });
});

describe('long sidebar titles', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    // Browsers parse the title's transform; jsdom has no DOMMatrix.
    vi.stubGlobal(
      'DOMMatrixReadOnly',
      class {
        m41 = 0;
      }
    );
    // Desktop layout: the title swipe is a desktop-row gesture.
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    // These tests start a drag but never end it; the drag state is shared by every file in the worker.
    clearSessionMentionDrag();
    if (root) act(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    vi.unstubAllGlobals();
  });

  /** A row whose title overflows its clip by 200px, laid out the way a browser would. */
  function renderLongTitleRow() {
    act(() => {
      root?.render(
        <SessionList
          sessions={[
            {
              sessionId: 'long',
              title: 'Polish the animated sidebar title for long conversations',
              repoFullName: 'acme/web',
              branchName: '',
              latestMessageAt: '2026-10-18T00:00:00.000Z',
              addedLines: 0,
              deletedLines: 0,
              isWorking: false,
              hasUnreadMessages: false,
              isOffline: false,
              isWaitingPermission: false,
            },
          ]}
          repos={[{ repoFullName: 'acme/web', collapsed: false }]}
        />
      );
    });
    const row = container?.querySelector<HTMLElement>('[data-sidebar-session-id="long"]');
    const clip = row?.querySelector<HTMLElement>('[data-sidebar-title-clip]');
    const title = row?.querySelector<HTMLElement>('[data-sidebar-session-title]');
    if (!row || !clip || !title) throw new Error('long title row did not render');
    Object.defineProperty(title, 'scrollWidth', { configurable: true, value: 400 });
    Object.defineProperty(clip, 'clientWidth', { configurable: true, value: 200 });
    clip.getBoundingClientRect = () => new DOMRect(0, 0, 200, 20);
    row.setPointerCapture = vi.fn();
    return row;
  }

  function pointer(target: HTMLElement, type: string, pointerType: string, clientX: number) {
    const event = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY: 10,
      pointerId: 1,
      pointerType,
    });
    act(() => {
      target.dispatchEvent(event);
    });
  }

  /** Pulls the title sideways, then lets the browser start its drag. */
  function pullTitleSideways(row: HTMLElement, pointerType: string) {
    pointer(row, 'pointerdown', pointerType, 20);
    for (const x of [28, 40, 60]) pointer(row, 'pointermove', pointerType, x);
    const setData = vi.fn();
    const dragStart = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(dragStart, 'dataTransfer', {
      value: { setData, effectAllowed: 'none', types: [] },
    });
    act(() => {
      row.dispatchEvent(dragStart);
    });
    return { dragStart, setData };
  }

  it('drags the conversation, not its title, when a mouse pulls it sideways', () => {
    const row = renderLongTitleRow();
    const { dragStart, setData } = pullTitleSideways(row, 'mouse');
    expect(row.hasAttribute('data-sidebar-title-swiping')).toBe(false);
    expect(dragStart.defaultPrevented).toBe(false);
    expect(setData).toHaveBeenCalledWith('application/x-lody-session-mention', 'long');
  });

  it('keeps sliding the title under a finger', () => {
    const row = renderLongTitleRow();
    const { dragStart } = pullTitleSideways(row, 'touch');
    expect(row.hasAttribute('data-sidebar-title-swiping')).toBe(true);
    expect(dragStart.defaultPrevented).toBe(true);
  });
});
