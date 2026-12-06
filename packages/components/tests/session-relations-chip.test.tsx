// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Provider, createStore } from 'jotai';
import { getSessionRoomId, type SessionId, type SessionMeta } from '@lody/shared';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import {
  CurrentSessionRelationsChip,
  SessionRelationsChip,
} from '../src/components/sessions/session-relations-chip';
import { ParentConversationPickerDialog } from '../src/components/sessions/parent-conversation-picker-dialog';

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

it('requires confirmation, disables duplicate submits, and exposes restore only after the stop succeeds', async () => {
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
  expect(button('Confirm').disabled).toBe(true);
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

it('ParentConversationPickerDialog resolves root parent, filters invalid/search candidates, saves, and keeps errors visible', async () => {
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
  ];
  const store = createStore();
  store.set(
    sessionMetaCacheAtom,
    Object.fromEntries(sessions.map((s) => [getSessionRoomId(s.id), s]))
  );

  const onClose = vi.fn();
  const selections: Array<[SessionId, SessionId | null]> = [];
  let shouldFail = false;
  const onSelectParent = async (sessionId: SessionId, parentId: SessionId | null) => {
    if (shouldFail) throw new Error('Permission denied');
    selections.push([sessionId, parentId]);
  };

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

  // Only eligible root conversations appear (`parent-a` and `parent-b`), never self/tab/descendant/archived.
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

  // Failing save keeps dialog open and renders inline alert.
  shouldFail = true;
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[data-parent-candidate-id="parent-b"]')!.click()
  );
  expect(onClose).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Permission denied');

  // Successful detach and attach close the dialog with the expected target.
  shouldFail = false;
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
