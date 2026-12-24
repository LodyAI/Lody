// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Provider, createStore } from 'jotai';
import { ModalContainerProvider } from '@lody/ui/popup-container';
import {
  getSessionRoomId,
  type SessionId,
  type SessionMeta,
  type MachineId,
  type LodyPresenceInstanceId,
} from '@lody/shared';
import { lodyPresenceNowMsAtom, lodyPresenceStatesAtom } from '../src/atoms/presence';
import {
  SubConversationsPanel,
  useHasSubConversations,
} from '../src/components/sessions/sub-conversations-panel';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { toastManager } from '../src/lib/toast';
import {
  CurrentSessionRelationsChip,
  SessionRelationsChip,
} from '../src/components/sessions/session-relations-chip';
import {
  ParentConversationPickerDialog,
  ParentConversationPickerHost,
  useOpenParentConversationPicker,
} from '../src/components/sessions/parent-conversation-picker-dialog';

const visibleSessionMetasOverride = vi.hoisted(() => ({
  allActiveSessions: [] as SessionMeta[],
  historyOnlySessionIds: new Set<string>(),
}));
vi.mock('../src/hooks/use-visible-session-metas', () => ({
  useVisibleSessionMetas: () => ({
    allActiveSessions: visibleSessionMetasOverride.allActiveSessions,
    historyOnlySessionIds: visibleSessionMetasOverride.historyOnlySessionIds,
  }),
}));
vi.mock('../src/hooks/use-session-actions', () => ({ useSessionActions: () => ({}) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string) => fallback,
    i18n: { language: 'en' },
  }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

it('requires confirmation, closes it at once, blocks duplicate submits, and exposes restore only after the stop succeeds', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  let complete!: () => void;
  const request = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const accepted: boolean[] = [];
  const session = {
    id: 'root',
    machineId: 'machine',
    userId: 'user',
    cliType: 'builtin',
    agentType: 'codex',
    title: 'Work',
    createdAt: '2026-10-11T00:00:00Z',
  } as SessionMeta;
  function Harness() {
    const [stopped, setStopped] = useState(false);
    return (
      <Provider>
        <SessionRelationsChip
          tree={{ session: { ...session, collaborationStopped: stopped }, tabs: [], children: [] }}
          currentSessionId={session.id}
          onOpenSession={() => {}}
          defaultOpen
          onSetCollaborationStopped={async (next) => {
            if (next) await request;
            accepted.push(next);
            setStopped(next);
          }}
        />
      </Provider>
    );
  }
  await act(async () => root.render(createElement(Harness)));
  const button = (name: string) => {
    const match = [...document.querySelectorAll('button')].find(
      (item) => item.textContent === name
    );
    if (!match) throw new Error(`Missing button: ${name}`);
    return match;
  };
  await act(async () => button('Stop all conversation collaboration').click());
  expect(document.body.textContent).toContain(
    'This will stop all conversations in the conversation tree.'
  );
  await act(async () => button('Cancel').click());
  expect(accepted).toEqual([]);
  await act(async () => button('Stop all conversation collaboration').click());
  await act(async () => button('Confirm').click());
  // The confirmation is gone before the request settles; only its own trigger waits.
  expect(
    document.querySelector('[role="dialog"]:not([data-ending-style])')?.textContent
  ).not.toContain('This will stop all conversations in the conversation tree.');
  expect(button('Stop all conversation collaboration').disabled).toBe(true);
  expect(accepted).toEqual([]);
  await act(async () => {
    complete();
    await request;
  });
  expect(accepted).toEqual([true]);
  expect(document.body.textContent).toContain('Collaboration stopped.');
  await act(async () => button('Restore collaboration').click());
  expect(accepted).toEqual([true, false]);
  expect(button('Stop all conversation collaboration')).toBeDefined();
});

it('keeps contained Tabs on the root scroll row and navigates to the exact Tab', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const session = {
    id: 'root',
    machineId: 'machine',
    userId: 'user',
    cliType: 'builtin',
    agentType: 'codex',
    title: 'Root conversation with a long title',
    createdAt: '2026-10-11T00:00:00Z',
  } as SessionMeta;
  const tab = {
    ...session,
    id: 'tab',
    parentSessionId: session.id,
    title: 'Contained Tab with a long title',
  } as SessionMeta;
  const child = {
    ...session,
    id: 'child',
    openedBySessionId: session.id,
    title: 'Opened conversation',
    lastFailedUserMsgId: 'turn-1',
    lastHandledUserMsgId: 'turn-1',
  } as SessionMeta;
  let destination: unknown;
  await act(async () =>
    root.render(
      <Provider>
        <SessionRelationsChip
          tree={{ session, tabs: [tab], children: [{ session: child, tabs: [], children: [] }] }}
          currentSessionId={tab.id}
          onOpenSession={(target) => {
            destination = target;
          }}
          defaultOpen
        />
      </Provider>
    )
  );
  const pill = (id: string) => {
    const element = document.querySelector<HTMLButtonElement>(
      `[data-session-relation-row="${id}"]`
    );
    if (!element) throw new Error(`Missing relation pill: ${id}`);
    return element;
  };
  const row = pill('root').closest('[data-scroll-area-viewport]');
  expect(row).not.toBeNull();
  expect(pill('tab').closest('[data-scroll-area-viewport]')).toBe(row);
  expect(pill('child').closest('[data-scroll-area-viewport]')).not.toBe(row);
  expect(pill('child').querySelector('[data-session-failed-turn]')).not.toBeNull();
  expect(pill('tab').title).toBe(tab.title);
  expect(pill('tab').getAttribute('aria-current')).toBe('page');
  await act(async () => pill('tab').click());
  expect(destination).toEqual({ sessionId: 'root', tabSessionId: 'tab' });
});

it('CurrentSessionRelationsChip hides the Parent… action in read-only views', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const makeMeta = (overrides: Partial<SessionMeta> & { id: string }): SessionMeta =>
    ({
      machineId: 'machine',
      userId: 'user',
      cliType: 'builtin',
      agentType: 'codex',
      title: overrides.id,
      createdAt: '2026-10-11T00:00:00Z',
      ...overrides,
    }) as SessionMeta;
  const parent = makeMeta({ id: 'root-a' });
  const child = makeMeta({ id: 'child-1', openedBySessionId: parent.id });
  const store = createStore();
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId(parent.id)]: parent,
    [getSessionRoomId(child.id)]: child,
  });

  const renderChip = async (readOnly: boolean) => {
    await act(async () =>
      root.render(
        <Provider store={store}>
          <CurrentSessionRelationsChip
            sessionId={child.id}
            readOnly={readOnly}
            onOpenSession={() => {}}
          />
        </Provider>
      )
    );
    const trigger = container.querySelector<HTMLButtonElement>('button');
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());
  };

  await renderChip(true);
  expect(
    [...document.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Parent…'))
  ).toBeUndefined();

  await act(async () => root.unmount());
  const root2 = createRoot(container);
  cleanup = async () => {
    await act(async () => root2.unmount());
    container.remove();
  };
  await act(async () =>
    root2.render(
      <Provider store={store}>
        <CurrentSessionRelationsChip
          sessionId={child.id}
          readOnly={false}
          onOpenSession={() => {}}
        />
      </Provider>
    )
  );
  const trigger2 = container.querySelector<HTMLButtonElement>('button');
  await act(async () => trigger2!.click());
  expect(
    [...document.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Parent…'))
  ).toBeDefined();
});

it('ParentConversationPickerDialog resolves root parent, filters invalid/search candidates, closes at once, and offers a failed save again', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const makeMeta = (overrides: Partial<SessionMeta> & { id: string }): SessionMeta =>
    ({
      machineId: 'machine',
      userId: 'user',
      cliType: 'builtin',
      agentType: 'codex',
      title: overrides.id,
      createdAt: '2026-10-11T00:00:00Z',
      ...overrides,
    }) as SessionMeta;

  // Target was opened from a contained Tab (`tab-a` under `parent-a`), so its
  // effective root parent must resolve to `parent-a`. Its own descendant,
  // contained Tabs, and archived sessions must be excluded from the picker.
  const sessions: SessionMeta[] = [
    makeMeta({ id: 'parent-a', title: 'Auth refactor', lastMessageAt: 2_000 }),
    makeMeta({ id: 'tab-a', parentSessionId: 'parent-a' as SessionId, title: 'Auth tab' }),
    makeMeta({ id: 'parent-b', title: 'Billing redesign', lastMessageAt: 3_000 }),
    makeMeta({ id: 'target', title: 'Worker task', openedBySessionId: 'tab-a' as SessionId }),
    makeMeta({
      id: 'descendant',
      title: 'Sub-worker',
      parentConversationId: 'target' as SessionId,
    }),
    makeMeta({ id: 'archived-root', title: 'Archived', isArchived: true }),
    makeMeta({ id: 'private-foreign', title: 'Secret teammate work', userId: 'other-user' }),
    makeMeta({ id: 'readonly-shared', title: 'Read-only shared', userId: 'other-user' }),
  ];
  const store = createStore();
  store.set(
    sessionMetaCacheAtom,
    Object.fromEntries(sessions.map((s) => [getSessionRoomId(s.id), s]))
  );
  // Private foreign session is excluded from visible sessions; readonly-shared is history-only.
  visibleSessionMetasOverride.allActiveSessions = sessions.filter(
    (s) => s.id !== 'private-foreign' && !s.isArchived
  );
  visibleSessionMetasOverride.historyOnlySessionIds = new Set(['readonly-shared']);

  const onClose = vi.fn();
  const selections: Array<[SessionId, SessionId | null]> = [];
  let shouldFail = false;
  const onSelectParent = async (sessionId: SessionId, parentId: SessionId | null) => {
    if (shouldFail) throw new Error('Permission denied');
    selections.push([sessionId, parentId]);
  };

  // Mount inside a Vaul-like ModalContainerProvider to verify the workspace-singleton host
  // portals inside the triggering modal container rather than document.body.
  const drawerPortal = document.createElement('div');
  drawerPortal.setAttribute('data-vaul-no-drag', '');
  document.body.append(drawerPortal);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
    drawerPortal.remove();
  };
  function TriggerInsideDrawer() {
    const openPicker = useOpenParentConversationPicker();
    return (
      <button
        type="button"
        data-open-picker=""
        onClick={() =>
          openPicker({
            sessionId: 'target' as SessionId,
            sessionTitle: 'Worker task',
            onSelectParent,
          })
        }
      >
        Open
      </button>
    );
  }

  await act(async () =>
    root.render(
      <Provider store={store}>
        <ModalContainerProvider container={drawerPortal}>
          <TriggerInsideDrawer />
        </ModalContainerProvider>
        <ParentConversationPickerHost />
      </Provider>
    )
  );
  await act(async () => document.querySelector<HTMLButtonElement>('[data-open-picker]')!.click());
  expect(drawerPortal.querySelector('[data-parent-candidate-id="parent-a"]')).not.toBeNull();
  // Cleanly close the host test before running direct dialog assertions below.
  await act(async () =>
    drawerPortal.querySelector<HTMLButtonElement>('[data-parent-candidate-id="parent-a"]')!.click()
  );
  expect(drawerPortal.querySelector('[data-parent-candidate-id]')).toBeNull();

  await act(async () =>
    root.render(
      <Provider store={store}>
        <ParentConversationPickerDialog
          target={{ sessionId: 'target' as SessionId, sessionTitle: 'Worker task' }}
          onClose={onClose}
          onSelectParent={onSelectParent}
        />
      </Provider>
    )
  );

  // Only visible manageable root conversations appear (`parent-a` and `parent-b`), never self/tab/descendant/archived/private/read-only.
  const candidateIds = () =>
    [...document.querySelectorAll<HTMLButtonElement>('[data-parent-candidate-id]')].map((el) =>
      el.getAttribute('data-parent-candidate-id')
    );
  expect(candidateIds()).toEqual(['parent-a', 'parent-b']);
  expect(
    document.querySelector('[data-parent-candidate-id="parent-a"]')?.getAttribute('aria-pressed')
  ).toBe('true');

  // Search input narrows candidates live.
  const input = document.querySelector<HTMLInputElement>('input');
  expect(input).not.toBeNull();
  const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setNativeValue.call(input, 'billing');
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(candidateIds()).toEqual(['parent-b']);

  // A failing save closes too; its toast repeats the same choice.
  const addToast = vi.spyOn(toastManager, 'add');
  shouldFail = true;
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[data-parent-candidate-id="parent-b"]')!.click()
  );
  expect(onClose).toHaveBeenCalledTimes(1);
  const failure = addToast.mock.lastCall?.[0];
  addToast.mockRestore();
  expect(failure?.description).toBe('Permission denied');
  shouldFail = false;
  await act(async () => failure?.actionProps?.onClick?.({} as never));
  expect(selections).toEqual([['target', 'parent-b']]);
  selections.length = 0;
  onClose.mockClear();

  // Successful detach and attach close the dialog with the expected target.
  await act(async () => document.querySelector<HTMLButtonElement>('[data-parent-detach]')!.click());
  expect(selections).toEqual([['target', null]]);
  expect(onClose).toHaveBeenCalledTimes(1);

  await act(async () =>
    document.querySelector<HTMLButtonElement>('[data-parent-candidate-id="parent-b"]')!.click()
  );
  expect(selections).toEqual([
    ['target', null],
    ['target', 'parent-b'],
  ]);
  expect(onClose).toHaveBeenCalledTimes(2);
});

it('groups visible descendants, rolls up tabs and reacts to live work, read receipts and archive', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const store = createStore();
  const now = Date.parse('2026-10-11T00:00:00Z');
  store.set(lodyPresenceNowMsAtom, now);
  const meta = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({
    id: id as SessionId,
    title: id,
    machineId: 'machine' as MachineId,
    userId: 'user',
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: new Date(now).toISOString(),
    ...extra,
  });
  const parent = meta('parent');
  const tab = meta('tab', { parentSessionId: parent.id });
  const child = meta('child', {
    openedBySessionId: tab.id,
    lastMessageAt: now,
    settledAt: now - 1,
  });
  const nested = meta('nested', {
    parentConversationId: child.id,
    status: { type: 'running' },
    unreadMessageAt: null,
    lastMessageAt: now,
  });
  const working = meta('working', { parentConversationId: parent.id, lastMessageAt: now });
  const side = meta('side', { parentSessionId: working.id, childSessionPlacement: 'side-panel' });
  const done = meta('done', { parentConversationId: parent.id, settledAt: now });
  const detached = meta('detached', { openedBySessionId: parent.id, parentConversationId: null });
  const hidden = meta('hidden', { openedBySessionId: parent.id });
  const archived = meta('archived', { openedBySessionId: parent.id, isArchived: true });
  const previous = visibleSessionMetasOverride.allActiveSessions;
  cleanup = async () => {
    await act(async () => root.unmount());
    visibleSessionMetasOverride.allActiveSessions = previous;
  };
  let destination: unknown;
  function Harness() {
    const available = useHasSubConversations(parent.id);
    return (
      <>
        <output>{String(available)}</output>
        <SubConversationsPanel
          sessionId={parent.id}
          onOpenSession={(target) => {
            destination = target;
          }}
        />
      </>
    );
  }
  const render = async (sessions: SessionMeta[]) => {
    visibleSessionMetasOverride.allActiveSessions = sessions.filter((item) => item !== hidden);
    await act(async () => {
      store.set(
        sessionMetaCacheAtom,
        Object.fromEntries(sessions.map((item) => [getSessionRoomId(item.id), item]))
      );
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      );
    });
  };
  const groups = () =>
    [...container.querySelectorAll('section')].map((section) => [
      section.getAttribute('aria-label'),
      ...[...section.querySelectorAll('button')].map((item) => item.textContent),
    ]);
  const presence = {
    kind: 'session',
    sessionId: side.id,
    machineId: side.machineId,
    instanceId: 'instance' as LodyPresenceInstanceId,
    updatedAt: now,
  } as const;
  store.set(lodyPresenceStatesAtom, {
    side: { ...presence, status: { type: 'requestPermission' } },
  });
  await render([parent, tab, child, nested, working, side, done, detached, hidden, archived]);
  expect(groups()).toEqual([
    ['Unread', 'child'],
    ['Idle', 'nested'],
    ['Working', 'working'],
    ['Settled', 'done'],
  ]);
  expect(container.querySelector('[aria-label="Waiting for permission"]')).not.toBeNull();
  await act(async () => {
    store.set(lodyPresenceStatesAtom, {
      side: { ...presence, status: { type: 'running' } },
    });
  });
  const workingRow = container.querySelector('section[aria-label="Working"] button')!;
  expect(workingRow.querySelector('[role="img"][aria-label="Working"]')).not.toBeNull();
  expect(workingRow.querySelector('[data-session-working-indicator]')).toBeNull();
  await act(async () =>
    container.querySelector<HTMLButtonElement>('section[aria-label="Idle"] button')!.click()
  );
  expect(destination).toEqual({ sessionId: nested.id });
  await act(async () => {
    store.set(lodyPresenceStatesAtom, {});
  });
  expect(groups()).toEqual([
    ['Unread', 'child', 'working'],
    ['Idle', 'nested'],
    ['Settled', 'done'],
  ]);
  await render([parent, tab, { ...child, lastReadAt: now }, detached, archived]);
  expect(container.querySelector('output')?.textContent).toBe('true');
  expect(groups()).toEqual([['Idle', 'child']]);
  await render([parent, tab, { ...child, isArchived: true }, detached, archived]);
  expect(container.querySelector('output')?.textContent).toBe('false');
  expect(groups()).toEqual([]);
  expect(container.textContent).toContain('No active sub-conversations');
});
