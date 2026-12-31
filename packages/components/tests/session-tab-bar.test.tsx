// @vitest-environment jsdom

import { Provider, createStore } from 'jotai';
import { act, StrictMode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  type MachineId,
  type SessionId,
  type SessionMeta,
  getLodySessionPresenceKey,
  getServerNow,
  type LodyPresenceInstanceId,
} from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionTabBar } from '../src/components/sessions/session-tab-bar';
import { useEmptySessionDraft } from '../src/hooks/use-empty-session-draft';
import { createDraftSessionTab, type DraftSessionTab } from '../src/lib/session-draft-tabs';
import { Tooltip } from '@lody/ui/tooltip';
import { FocusScope } from '../src/ui/focus-scope';
import { WORKSPACE_FOCUS_SCOPES } from '../src/atoms/focus-layer';
import { lodyPresenceStatesAtom } from '../src/atoms/presence';

describe('session-tab-bar', () => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;

  const machineId = 'machine-1' as MachineId;
  const parentSession: SessionMeta = {
    id: 'session-parent' as SessionId,
    machineId,
    createdAt: '2026-08-26T00:00:00.000Z',
    title: 'Main session',
    userId: 'user-1',
    status: { type: 'idle' },
    cliType: 'builtin',
    agentType: 'codex',
  };
  const childSession: SessionMeta = {
    ...parentSession,
    id: 'session-child' as SessionId,
    title: 'Child session',
  };

  class TestPointerEvent extends MouseEvent {
    readonly pointerType: string;

    constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
      super(type, init);
      this.pointerType = init.pointerType ?? '';
    }
  }

  describe('SessionTabBar drag sources', () => {
    let root: Root;
    let container: HTMLDivElement;

    beforeEach(() => {
      Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
        configurable: true,
        value: () => true,
      });
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
        configurable: true,
        value: vi.fn(),
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(async () => {
      await act(async () => root.unmount());
      container.remove();
      vi.restoreAllMocks();
    });

    async function renderTabBar(
      childSessions: SessionMeta[],
      parent = parentSession,
      onTabClose = vi.fn(),
      closedSessions: SessionMeta[] = []
    ) {
      await act(async () => {
        root.render(
          <Provider store={createStore()}>
            <Tooltip.Provider>
              <FocusScope id={WORKSPACE_FOCUS_SCOPES.sessionConversation}>
                <SessionTabBar
                  variant="session"
                  parentSession={parent}
                  childSessions={childSessions}
                  draftTabs={[]}
                  archivedChildSessions={closedSessions}
                  activeTabSessionId={parentSession.id}
                  onTabSelect={vi.fn()}
                  onNewTab={vi.fn()}
                  onTabClose={onTabClose}
                  onTabRestore={vi.fn()}
                />
              </FocusScope>
            </Tooltip.Provider>
          </Provider>
        );
      });
    }

    it.each(['Enter', ' '])('does not cancel %s on the nested close button', async (key) => {
      const onClose = vi.fn();
      await renderTabBar([childSession], parentSession, onClose);
      const button = container.querySelector<HTMLButtonElement>(
        '[role="tab"] button[aria-label="Close tab"]'
      )!;
      button.focus();
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => {
        button.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      // jsdom does not synthesize the native button click from keyboard events.
      await act(async () => {
        button.click();
      });
      expect(onClose).toHaveBeenCalledWith(parentSession.id);
    });

    it('middle-click closes only the targeted tab and leaves the last tab open', async () => {
      const draft = createDraftSessionTab({
        cliType: 'builtin',
        agentType: 'codex',
        modeId: null,
        modelId: null,
      });
      function Tabs() {
        const [active, select] = useState<string>(parentSession.id);
        const [closed, setClosed] = useState<string[]>([]);
        const [viewerOpen, setViewerOpen] = useState(true);
        return (
          <SessionTabBar
            parentSession={{ ...parentSession, isTabClosed: closed.includes(parentSession.id) }}
            childSessions={closed.includes(childSession.id) ? [] : [childSession]}
            draftTabs={closed.includes(draft.id) ? [] : [draft]}
            archivedChildSessions={[]}
            viewerTabs={viewerOpen ? [{ id: 'review', type: 'diff', label: 'Diff' }] : []}
            activeTabSessionId={active}
            onTabSelect={select}
            onTabRename={() => {}}
            onTabClose={(id) => setClosed((ids) => [...ids, id])}
            onViewerTabClose={(id) => setViewerOpen(id !== 'review')}
          />
        );
      }
      await act(async () =>
        root.render(
          <Tooltip.Provider>
            <Tabs />
          </Tooltip.Provider>
        )
      );
      const click = async (target: Element, button = 1) => {
        const init = { bubbles: true, cancelable: true, button };
        const down = new MouseEvent('mousedown', init);
        const auxClick = new MouseEvent('auxclick', init);
        await act(async () => {
          target.dispatchEvent(down);
          target.dispatchEvent(auxClick);
        });
        return [down.defaultPrevented, auxClick.defaultPrevented];
      };
      const parent = container.querySelector('#session-tab-session-parent')!;
      const child = container.querySelector('#session-tab-session-child')!;
      expect(await click(child, 2)).toEqual([false, false]);
      await act(async () => {
        child.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      });
      const input = child.querySelector('input')!;
      expect(await click(input)).toEqual([false, false]);
      expect(await click(child.querySelector('span')!)).toEqual([true, false]);
      expect(input.isConnected).toBe(true);
      await act(async () => input.blur());
      expect(await click(child.querySelector('span')!)).toEqual([true, true]);
      expect(child.isConnected).toBe(false);
      expect(parent.getAttribute('aria-selected')).toBe('true');
      await click(container.querySelector('[data-id^="draft-tab:"]')!);
      await click(container.querySelector('#viewer-tab-review')!);
      expect(container.querySelectorAll('[role="tab"]')).toHaveLength(1);
      expect(await click(parent)).toEqual([false, false]);
      expect(parent.isConnected).toBe(true);
    });

    it('closes the last main tab to one local draft and retains the closed-list reopen action', async () => {
      function Harness() {
        const [parent, setParent] = useState({
          ...parentSession,
          lastMessageAt: 200,
          lastReadAt: 100,
        });
        const [drafts, setDrafts] = useState<DraftSessionTab[]>([]);
        const [selected, setSelected] = useState<string>(parent.id);
        const closed = parent.isTabClosed === true;
        useEmptySessionDraft({
          enabled: selected === 'empty',
          parent,
          drafts,
          onCreate: (draft) => setDrafts((prev) => [...prev, draft]),
          onSelect: setSelected,
        });
        const closeParent = () => {
          setParent({ ...parent, isTabClosed: true });
          setSelected('empty');
        };
        const reopen = (id: SessionId) => {
          if (id === parent.id) {
            setParent({ ...parent, isTabClosed: false });
            setSelected(id);
          }
        };
        return (
          <>
            <SessionTabBar
              parentSession={parent}
              childSessions={[]}
              draftTabs={drafts}
              archivedChildSessions={closed ? [parent] : []}
              activeTabSessionId={selected}
              onTabSelect={() => {}}
              onNewTab={() => {}}
              onTabClose={(id) => {
                if (id === parent.id) closeParent();
              }}
              onTabRestore={reopen}
            />
            <output>{selected}</output>
            {/* The lone tab shows no close button; close it the way a shortcut
              or another client would. */}
            <button type="button" data-close-parent onClick={() => closeParent()}>
              close
            </button>
          </>
        );
      }
      await act(async () =>
        root.render(
          <Provider store={createStore()}>
            <Tooltip.Provider>
              <StrictMode>
                <Harness />
              </StrictMode>
            </Tooltip.Provider>
          </Provider>
        )
      );
      expect(container.querySelector('#session-tab-session-parent button')).toBeNull();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-close-parent]')!.click()
      );
      expect(container.querySelectorAll('[role="tab"]')).toHaveLength(1);
      // The draft that replaces it is also alone, so it has no close button either.
      expect(container.querySelector('[role="tab"] button[aria-label^="Close"]')).toBeNull();
      expect(container.querySelector('output')?.textContent).toMatch(/^draft:/);
      // Output the user has not read stays discoverable through the closed list.
      const closedTabs = container.querySelector<HTMLButtonElement>(
        '[aria-label="Closed conversations: Unread messages"]'
      )!;
      expect(closedTabs.querySelector('[data-closed-tabs-unread]')).not.toBeNull();
      await act(async () => closedTabs.click());
      expect(document.querySelector('[aria-label="Unread messages"]')).not.toBeNull();
      await act(async () =>
        document
          .querySelector<HTMLButtonElement>('[aria-label="Reopen conversation: Main session"]')!
          .click()
      );
      expect(container.querySelector('#session-tab-session-parent')).not.toBeNull();
      expect(container.querySelector('output')?.textContent).toBe(parentSession.id);
    });

    it('removes closed and archived conversations from the visible strip', async () => {
      await renderTabBar([{ ...childSession, isArchived: true }], {
        ...parentSession,
        isTabClosed: true,
      });
      expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
      expect(container.querySelector('[aria-label="New tab"]')).not.toBeNull();
    });

    it('keeps the open tabs of an archived workspace visible for review', async () => {
      const closedChild = {
        ...childSession,
        id: 'session-closed-child' as SessionId,
        isArchived: true,
        isTabClosed: true,
      };
      await renderTabBar(
        [{ ...childSession, isArchived: true }, closedChild],
        { ...parentSession, isArchived: true },
        vi.fn(),
        [closedChild]
      );
      expect(
        Array.from(container.querySelectorAll('[role="tab"]'), (tab) => tab.textContent)
      ).toEqual(['Main session', 'Child session']);
      // Review-only: no new conversation can start until the workspace is restored.
      expect(container.querySelector('[aria-label="New tab"]')).toBeNull();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Closed conversations"]')!.click()
      );
      // Reopening a closed tab of an archived workspace does not restore it.
      expect(
        document.querySelector('[aria-label="Reopen conversation: Child session"]')
      ).not.toBeNull();
      expect(document.querySelector('[aria-label^="Restore session"]')).toBeNull();
    });

    it('offers Restore only for an archived child of a live workspace', async () => {
      const archivedChild = { ...childSession, isArchived: true };
      const closedChild = {
        ...childSession,
        id: 'session-closed-child' as SessionId,
        title: 'Closed child',
        isTabClosed: true,
      };
      await renderTabBar([], parentSession, vi.fn(), [archivedChild, closedChild]);
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Closed conversations"]')!.click()
      );
      expect(
        document.querySelector('[aria-label="Restore session: Child session"]')
      ).not.toBeNull();
      expect(
        document.querySelector('[aria-label="Reopen conversation: Closed child"]')
      ).not.toBeNull();
    });

    it('waits for hydration and reuses an existing draft without replacing its input', async () => {
      const existing = {
        ...createDraftSessionTab({
          cliType: 'builtin',
          agentType: 'codex',
          modeId: null,
          modelId: null,
        }),
        prompt: 'Keep my input',
      };
      function Harness({ ready }: { ready: boolean }) {
        const [drafts, setDrafts] = useState([existing]);
        const [selected, setSelected] = useState<string>('empty');
        useEmptySessionDraft({
          enabled: ready && selected === 'empty',
          parent: parentSession,
          drafts,
          onCreate: (draft) => setDrafts((prev) => [...prev, draft]),
          onSelect: setSelected,
        });
        return <output>{JSON.stringify({ selected, drafts })}</output>;
      }
      await act(async () => root.render(<Harness ready={false} />));
      expect(JSON.parse(container.textContent!).selected).toBe('empty');
      await act(async () => root.render(<Harness ready />));
      expect(JSON.parse(container.textContent!)).toEqual({
        selected: existing.id,
        drafts: [existing],
      });
    });

    it('remounts the tab strip and clears rename and pointer-armed geometry across root session switches', async () => {
      const otherParent: SessionMeta = {
        ...parentSession,
        id: 'session-other' as SessionId,
        title: 'Other solo session',
      };
      const store = createStore();
      const renderFor = async (parent: SessionMeta, children: SessionMeta[]) => {
        await act(async () => {
          root.render(
            <Provider store={store}>
              <Tooltip.Provider>
                <FocusScope id={WORKSPACE_FOCUS_SCOPES.sessionConversation}>
                  <SessionTabBar
                    variant="session"
                    parentSession={parent}
                    childSessions={children}
                    draftTabs={[]}
                    archivedChildSessions={[]}
                    activeTabSessionId={parent.id}
                    onTabSelect={vi.fn()}
                    onTabRename={vi.fn()}
                    onNewTab={vi.fn()}
                    onTabClose={vi.fn()}
                  />
                </FocusScope>
              </Tooltip.Provider>
            </Provider>
          );
        });
      };

      await renderFor(parentSession, [childSession]);
      const beforeStrip = container.querySelector<HTMLElement>('[data-adaptive-tab-strip]')!;
      const beforeParentTab = container.querySelector<HTMLElement>('#session-tab-session-parent')!;
      const viewport = container.querySelector<HTMLElement>('[data-adaptive-tab-strip-viewport]')!;

      // Arm rapid-close geometry capture and enter inline rename on session A.
      await act(async () => {
        viewport.dispatchEvent(new TestPointerEvent('pointerdown', { bubbles: true }));
        beforeParentTab.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      });
      expect(container.querySelector('input')).not.toBeNull();

      // Switch root session to a solo session without unmounting SessionTabBar.
      await renderFor(otherParent, []);
      const afterStrip = container.querySelector<HTMLElement>('[data-adaptive-tab-strip]')!;
      const afterParentTab = container.querySelector<HTMLElement>('#session-tab-session-other')!;
      const afterItem = container.querySelector<HTMLElement>('[data-adaptive-tab-strip-item]')!;

      expect(afterStrip).not.toBe(beforeStrip);
      expect(afterParentTab).not.toBe(beforeParentTab);
      expect(container.querySelector('input')).toBeNull();
      expect(afterItem.style.width).toBe('');
      expect(afterItem.style.flex).toBe('1 1 0px');

      // Switching back to session A must keep the canceled rename cleared and never steal focus.
      const externalButton = document.createElement('button');
      container.appendChild(externalButton);
      externalButton.focus();
      await renderFor(parentSession, [childSession]);
      expect(container.querySelector('input')).toBeNull();
      expect(document.activeElement).toBe(externalButton);
    });
  });
});

describe('session-tab-bar-status-slot', () => {
  /**
   * A sub-session tab is the ONLY place its own unread state can surface: child
   * tabs get no sidebar row of their own. The tab bar's single status slot is
   * priority-ordered `waiting > working > unread > agent icon`, matching the
   * sidebar row and the mobile tab sheet.
   */

  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;

  const machineId = 'machine-1' as MachineId;
  const NOW = 1_800_000_000_000;

  const parentSession: SessionMeta = {
    id: 'session-parent' as SessionId,
    machineId,
    createdAt: '2026-08-26T00:00:00.000Z',
    title: 'Main session',
    userId: 'user-1',
    status: { type: 'idle' },
    cliType: 'builtin',
    agentType: 'codex',
  };

  function child(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
    return {
      ...parentSession,
      id: id as SessionId,
      title: `Child ${id}`,
      ...overrides,
    };
  }

  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
      configurable: true,
      value: () => true,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  async function renderTabBar(
    childSessions: SessionMeta[],
    {
      activeTabSessionId = parentSession.id,
      parent = parentSession,
      presence = {},
      draftTabs = [],
      onTabSelect = vi.fn(),
      onTabClose,
    }: {
      activeTabSessionId?: string;
      parent?: SessionMeta;
      presence?: Record<string, 'running' | 'requestPermission'>;
      draftTabs?: DraftSessionTab[];
      onTabSelect?: (tabId: string) => void;
      onTabClose?: (tabId: string) => void;
    } = {}
  ) {
    const store = createStore();
    store.set(
      lodyPresenceStatesAtom,
      Object.fromEntries(
        Object.entries(presence).map(([sessionId, type]) => [
          getLodySessionPresenceKey(
            sessionId as SessionId,
            `p-${sessionId}` as LodyPresenceInstanceId
          ),
          {
            kind: 'session' as const,
            sessionId: sessionId as SessionId,
            machineId,
            instanceId: `p-${sessionId}` as LodyPresenceInstanceId,
            status: { type },
            updatedAt: getServerNow(),
          },
        ])
      )
    );
    await act(async () => {
      root.render(
        <Provider store={store}>
          <Tooltip.Provider>
            <FocusScope id={WORKSPACE_FOCUS_SCOPES.sessionConversation}>
              <SessionTabBar
                variant="session"
                parentSession={parent}
                childSessions={childSessions}
                draftTabs={draftTabs}
                archivedChildSessions={[]}
                activeTabSessionId={activeTabSessionId}
                onTabSelect={onTabSelect}
                onNewTab={vi.fn()}
                onTabClose={onTabClose}
              />
            </FocusScope>
          </Tooltip.Provider>
        </Provider>
      );
    });
  }

  function unreadDot(sessionId: string): Element | null {
    return container.querySelector(`#session-tab-${sessionId} [data-session-tab-unread]`);
  }

  describe('SessionTabBar status slot', () => {
    it('marks a background child tab whose last message arrived after the last read', async () => {
      await renderTabBar([child('session-child', { lastMessageAt: NOW, lastReadAt: NOW - 1_000 })]);

      expect(unreadDot('session-child')).not.toBeNull();
    });

    it('marks the parent tab when the main thread moved while a child tab is open', async () => {
      await renderTabBar([child('session-child')], {
        activeTabSessionId: 'session-child',
        parent: { ...parentSession, lastMessageAt: NOW, lastReadAt: NOW - 1_000 },
      });

      expect(unreadDot('session-parent')).not.toBeNull();
    });

    it('does not mark the tab the user is currently reading', async () => {
      await renderTabBar(
        [child('session-child', { lastMessageAt: NOW, lastReadAt: NOW - 1_000 })],
        {
          activeTabSessionId: 'session-child',
        }
      );

      expect(unreadDot('session-child')).toBeNull();
    });

    it('lets a working child tab show its spinner instead of the unread dot', async () => {
      await renderTabBar(
        [child('session-child', { lastMessageAt: NOW, lastReadAt: NOW - 1_000 })],
        {
          presence: { 'session-child': 'running' },
        }
      );

      expect(unreadDot('session-child')).toBeNull();
      expect(
        container.querySelector('#session-tab-session-child [data-slot="spinner"]')
      ).not.toBeNull();
    });

    it('shows the waiting-permission marker instead of the busy spinner', async () => {
      await renderTabBar(
        [child('session-child', { lastMessageAt: NOW, lastReadAt: NOW - 1_000 })],
        {
          presence: { 'session-child': 'requestPermission' },
        }
      );

      expect(
        container.querySelector('#session-tab-session-child [data-slot="spinner"]')
      ).toBeNull();
      expect(unreadDot('session-child')).toBeNull();
      const waitingMarker = container.querySelector(
        '#session-tab-session-child svg.lucide-hand[aria-hidden="true"]'
      );
      expect(waitingMarker).not.toBeNull();
    });

    it('exposes close buttons on active and inactive multi-tab strips without triggering tab selection on close', async () => {
      const onTabSelect = vi.fn();
      const onTabClose = vi.fn();
      const draftTab = createDraftSessionTab({
        cliType: 'builtin',
        agentType: 'codex',
        modeId: null,
        modelId: null,
      });

      await renderTabBar([child('session-child')], {
        activeTabSessionId: 'session-child',
        draftTabs: [draftTab],
        onTabSelect,
        onTabClose,
      });

      const parentTab = container.querySelector<HTMLElement>('#session-tab-session-parent')!;
      const childTab = container.querySelector<HTMLElement>('#session-tab-session-child')!;
      const parentClose = parentTab.querySelector<HTMLButtonElement>(
        'button[aria-label="Close tab"]'
      );
      const childClose = childTab.querySelector<HTMLButtonElement>(
        'button[aria-label="Close tab"]'
      );

      expect(parentTab.getAttribute('aria-selected')).toBe('false');
      expect(childTab.getAttribute('aria-selected')).toBe('true');
      expect(parentClose).not.toBeNull();
      expect(childClose).not.toBeNull();

      // Clicking close invokes onTabClose without selecting the tab.
      await act(async () => {
        childClose!.click();
      });
      expect(onTabClose).toHaveBeenCalledWith('session-child');
      expect(onTabSelect).not.toHaveBeenCalled();

      // Clicking close on a draft tab closes that draft without selecting it.
      const draftClose = container.querySelector<HTMLButtonElement>(
        `[data-id="draft-tab:${draftTab.id}"] button[aria-label="Close tab"]`
      );
      expect(draftClose).not.toBeNull();
      await act(async () => {
        draftClose!.click();
      });
      expect(onTabClose).toHaveBeenCalledWith(draftTab.id);
      expect(onTabSelect).not.toHaveBeenCalled();
    });
  });
});
