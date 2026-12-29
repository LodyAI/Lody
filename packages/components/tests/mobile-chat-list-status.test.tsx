// @vitest-environment jsdom
import { act, Profiler, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  planStatusViewCommand,
  type PinSection,
  type SessionId,
  type SessionMeta,
  type StatusViewCommand,
  type StatusViewState,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { toastManager } from '../src/lib/toast';
import {
  planStatusUndo,
  runArchiveActionWithUndo,
  runStatusActionWithUndo,
  statusFieldsOf,
} from '../src/lib/session-action-undo';
import { MobileChatList } from '../src/components/mobile/mobile-chat-list';
import type { MobileConversationItem } from '../src/components/mobile/mobile-project-screen';
import type { MobileStatusCommands } from '../src/components/mobile/use-mobile-status-list';
import { LIFT_DELAY_MS } from '../src/components/mobile/use-status-list-drag';
import {
  presetTimeFormatter,
  resolveCustomLaterTime,
} from '../src/components/mobile/mobile-later-sheet';
import { toStatusViewSession } from '../src/components/mobile/mobile-status-view';
import { initI18n } from '../src/i18n';
import { createTestI18n, withTestI18n } from './test-i18n';

/** The fake host runs the real shared planner and applies its writes to the rows. */

vi.mock('../src/ui/drawer', () => {
  const Part = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Drawer: ({ children, open }: { children?: ReactNode; open: boolean }) =>
      open ? <div data-test-sheet="">{children}</div> : null,
    DrawerContent: Part,
    DrawerTitle: Part,
    DrawerDescription: Part,
    DrawerClose: Part,
  };
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 21, 10, 0, 0);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function item(overrides: Partial<MobileConversationItem> & { id: string }): MobileConversationItem {
  return {
    kind: 'chat',
    title: overrides.id,
    latestMessageAt: NOW - HOUR,
    lastMessageAt: NOW - HOUR,
    lastReadAt: NOW,
    ...overrides,
  };
}

type Host = {
  chats: MobileConversationItem[];
  sections: PinSection[];
  /** When set, the next write fails (after the list has shown its held order). */
  fail?: boolean;
  /** When set, writes are planned but not applied yet (no read-back). */
  holdWrites?: boolean;
};

let container: HTMLDivElement;
let root: Root;
let setHost: (update: (host: Host) => Host) => void;
let currentHost: Host;

function apply(host: Host, state: StatusViewState, command: StatusViewCommand): Host {
  const writes = planStatusViewCommand(state, command, { nowMs: NOW, randomByte: () => 128 });
  let { chats, sections } = host;
  for (const write of writes) {
    if (write.type === 'session') {
      chats = chats.map((chat) => {
        if (chat.id !== write.sessionId) return chat;
        const next: MobileConversationItem = { ...chat };
        for (const [key, value] of Object.entries(write.patch))
          (next as Record<string, unknown>)[key] = value;
        return next;
      });
    } else if (write.type === 'putSection') {
      sections = [...sections.filter((section) => section.id !== write.section.id), write.section];
    } else {
      sections = sections.filter((section) => section.id !== write.sectionId);
    }
  }
  return { ...host, chats, sections };
}

type HarnessOptions = {
  writable?: boolean;
  preferable?: boolean;
  groupBy?: 'status' | 'project' | 'date' | 'none';
  scopeHiddenCounts?: Record<string, number>;
};

function Harness({
  initial,
  writable = true,
  preferable = true,
  groupBy = 'status',
  scopeHiddenCounts,
}: { initial: Host } & HarnessOptions) {
  const [host, update] = useState(initial);
  setHost = update;
  currentHost = host;
  const run = async (command: StatusViewCommand, state: StatusViewState) => {
    if (currentHost.fail) throw new Error('write refused');
    if (currentHost.holdWrites) return;
    update((current) => apply(current, state, command));
  };
  const stateOf = (): StatusViewState => ({
    sessions: [],
    sections: currentHost.sections,
    sectionsLoaded: true,
    canManageSections: true,
    nowMs: NOW,
  });
  const commands: MobileStatusCommands = {
    run,
    snooze: (sessionId, until) =>
      update((current) =>
        apply(current, withSessions(stateOf(), current), {
          type: 'snooze',
          sessionId,
          until,
          includeOpened: false,
        })
      ),
    settle: (sessionId) =>
      update((current) =>
        apply(current, withSessions(stateOf(), current), {
          type: 'settle',
          sessionId,
          includeOpened: false,
        })
      ),
    moveToFocus: (sessionId) =>
      update((current) =>
        apply(current, withSessions(stateOf(), current), {
          type: 'moveToFocus',
          sessionId,
          includeOpened: false,
        })
      ),
    report: () => {},
  };
  return (
    <MobileChatList
      chats={host.chats}
      groupBy={groupBy}
      capGroupPreviews
      pinSections={host.sections}
      statusCommands={commands}
      statusWritable={writable}
      statusPreferable={preferable}
      scopeHiddenCounts={scopeHiddenCounts}
      rowActions={{
        onTogglePin: (id, pinned) =>
          update((current) =>
            apply(current, withSessions(stateOf(), current), {
              type: 'setPinned',
              sessionId: id,
              pinned,
            })
          ),
        onArchive: () => {},
        onSetParentConversation: async (id, parentId) =>
          update((current) => ({
            ...current,
            chats: current.chats.map((chat) =>
              chat.id === id ? { ...chat, openedByRowSessionId: parentId } : chat
            ),
          })),
      }}
    />
  );
}

function withSessions(state: StatusViewState, host: Host): StatusViewState {
  return { ...state, sessions: host.chats.map((chat) => toStatusViewSession(chat)) };
}

function render(initial: Host, options: HarnessOptions | boolean = {}) {
  const resolved = typeof options === 'boolean' ? { writable: options } : options;
  act(() => {
    root.render(
      <Provider store={createStore()}>
        <Harness initial={initial} {...resolved} />
      </Provider>
    );
  });
}

/** Row ids in render order (every fixture row is top-level, so the id is its own). */
const rowTitles = () =>
  Array.from(container.querySelectorAll('[data-status-row-id]')).map(
    (row) => row.getAttribute('data-status-row-id') ?? ''
  );
const text = () => container.textContent ?? '';
const sheetButtons = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[data-test-sheet] button')).map(
    (button) => button.textContent?.trim() ?? ''
  );
const clickSheet = (label: string) => {
  const button = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-test-sheet] button')
  ).find((candidate) => candidate.textContent?.trim() === label);
  if (!button) throw new Error(`no sheet button ${label}: ${sheetButtons().join(', ')}`);
  act(() => button.click());
};
const heading = (label: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')).find(
    (button) => button.textContent?.trim().replace(/\d+$/, '') === label
  )!;
const rowElement = (id: string) =>
  container.querySelector<HTMLElement>(`[data-status-row-id="${id}"]`)!;

function pointer(type: string, target: Element, x: number, y: number, pointerId = 1) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button: 0,
  });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  act(() => {
    target.dispatchEvent(event);
  });
}

/** Long press without moving: the row's action menu. */
function longPress(id: string) {
  const row = rowElement(id);
  pointer('pointerdown', row, 10, 10);
  act(() => vi.advanceTimersByTime(LIFT_DELAY_MS));
  pointer('pointerup', row, 10, 10);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(NOW);
  await initI18n();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('phone Status grouping', () => {
  const tiers = (): MobileConversationItem[] => [
    item({ id: 'focus-a', orderKey: '80' }),
    item({ id: 'focus-b', orderKey: '81' }),
    item({ id: 'later', snoozedUntil: NOW + 3 * HOUR }),
    item({ id: 'settled', settledAt: NOW }),
    item({ id: 'quiet', latestMessageAt: NOW - 8 * DAY, lastMessageAt: NOW - 8 * DAY }),
    item({ id: 'pinned', isPinned: true }),
  ];

  it('shows Pinned, then Focus, with Later and Settled collapsed until opened', () => {
    render({ chats: tiers(), sections: [] });
    // Seven quiet days never settle a conversation: it stays in Focus, marked idle.
    expect(rowTitles()).toEqual(['pinned', 'focus-a', 'focus-b', 'quiet']);
    expect(text()).toContain('Later');
    act(() => heading('Later').click());
    expect(rowTitles()).toEqual(['pinned', 'focus-a', 'focus-b', 'quiet', 'later']);
    expect(rowElement('later').textContent).toContain('3h');
    act(() => heading('Settled').click());
    expect(rowTitles().slice(-1)).toEqual(['settled']);
  });

  it('marks a Focus row quiet for seven days as idle, and nothing else', () => {
    render({
      chats: [
        ...tiers(),
        item({
          id: 'quiet-working',
          latestMessageAt: NOW - 9 * DAY,
          lastMessageAt: NOW - 9 * DAY,
          isWorking: true,
        }),
      ],
      sections: [],
    });
    const idleRows = () =>
      Array.from(container.querySelectorAll('[data-chat-row-id]'))
        .filter((row) => row.querySelector('[data-idle-mark]'))
        .map((row) => row.getAttribute('data-chat-row-id'));
    expect(idleRows()).toEqual(['quiet']);
    const mark = rowElement('quiet').querySelector('[data-idle-mark]')!;
    expect(mark.getAttribute('aria-label')).toBe('Idle');
    expect(mark.getAttribute('title')).toBe('Quiet for 7 days');

    render({ chats: tiers(), sections: [] }, { groupBy: 'project' });
    expect(idleRows()).toEqual(['quiet']);
  });

  it('folds Settled past 20 rows behind Show more', () => {
    const settled = Array.from({ length: 23 }, (_, index) =>
      item({ id: `s${index}`, settledAt: NOW - index })
    );
    render({ chats: settled, sections: [] });
    act(() => heading('Settled').click());
    expect(rowTitles()).toHaveLength(20);
    expect(text()).toContain('Show more');
  });

  it('offers each tier its own swipe actions', () => {
    render({ chats: tiers(), sections: [] });
    act(() => heading('Settled').click());
    const actionsOf = (id: string) =>
      Array.from(
        rowElement(id).querySelectorAll<HTMLButtonElement>('[data-status-swipe-row] > div button')
      ).map((button) => button.getAttribute('aria-label'));
    expect(actionsOf('focus-a')).toEqual(['Pin', 'Settle', 'Later']);
    expect(actionsOf('settled')).toEqual(['Pin', 'Archive', 'Focus']);
    const focusButton = rowElement('settled').querySelector<HTMLButtonElement>(
      '[data-status-swipe-action][aria-label="Focus"]'
    )!;
    act(() => focusButton.click());
    expect(currentHost.chats.find((chat) => chat.id === 'settled')?.focusRestoredAt).toBe(NOW);
  });

  it('long press opens the action menu; Settle moves the row to Settled', () => {
    render({ chats: tiers(), sections: [] });
    longPress('focus-a');
    expect(sheetButtons()).toEqual(
      expect.arrayContaining(['Later', 'Settle', 'Pin Session', 'Move down', 'Archive Session'])
    );
    expect(sheetButtons()).not.toContain('Move to Focus');
    clickSheet('Settle');
    act(() => heading('Settled').click());
    expect(
      container.querySelector('[data-status-area="settled"][data-status-row-id="focus-a"]')
    ).not.toBeNull();
  });

  it('reorders Focus from the menu and holds the order until the write reads back', () => {
    render({ chats: tiers(), sections: [], holdWrites: true });
    longPress('focus-a');
    clickSheet('Move down');
    expect(rowTitles()).toEqual(['pinned', 'focus-b', 'focus-a', 'quiet']);
    act(() => setHost((host) => ({ ...host, holdWrites: false })));
    longPress('focus-b');
    clickSheet('Move down');
    expect(rowTitles()).toEqual(['pinned', 'focus-a', 'focus-b', 'quiet']);
  });

  it('drops the held order when the write is refused', async () => {
    render({ chats: tiers(), sections: [], fail: true });
    longPress('focus-a');
    clickSheet('Move down');
    await act(async () => {});
    expect(rowTitles()).toEqual(['pinned', 'focus-a', 'focus-b', 'quiet']);
  });

  it('drags a Settled row into Focus', () => {
    render({ chats: tiers(), sections: [] });
    act(() => heading('Settled').click());
    const target = rowElement('focus-a');
    target.getBoundingClientRect = () => ({ top: 0, height: 40, bottom: 40 }) as DOMRect;
    document.elementFromPoint = () => target;
    const dragged = rowElement('settled');
    pointer('pointerdown', dragged, 10, 300);
    act(() => vi.advanceTimersByTime(LIFT_DELAY_MS));
    pointer('pointermove', dragged, 10, 100);
    pointer('pointermove', dragged, 10, 5);
    expect(container.querySelector('[data-status-drop-indicator]')).not.toBeNull();
    pointer('pointerup', dragged, 10, 5);
    expect(rowTitles().slice(0, 3)).toEqual(['pinned', 'settled', 'focus-a']);
  });

  it('keeps status actions away from a read-only row but still lets it be pinned', () => {
    render({ chats: [item({ id: 'shared', readOnly: true }), item({ id: 'own' })], sections: [] });
    longPress('shared');
    expect(sheetButtons()).not.toContain('Settle');
    expect(sheetButtons()).not.toContain('Later');
    expect(sheetButtons()).toContain('Pin Session');
  });

  it('offers a read-only workspace member only pinning', () => {
    render(
      {
        chats: [item({ id: 'a', isPinned: true, pinSectionId: 'first' }), item({ id: 'own' })],
        sections: [{ id: 'first', name: 'First', orderKey: '80' }],
      },
      false
    );
    expect(container.querySelector('[data-status-section-menu]')).toBeNull();
    longPress('own');
    expect(sheetButtons()).toContain('Pin Session');
    for (const label of ['Later', 'Settle', 'Move down', 'Move to top'])
      expect(sheetButtons()).not.toContain(label);
  });

  it('acts on a nested opened conversation alone, never on its opener', () => {
    render({
      chats: [
        item({ id: 'opener', orderKey: '80' }),
        item({ id: 'child', openedBySessionId: 'opener', openedByRowSessionId: 'opener' }),
      ],
      sections: [],
    });
    expect(rowElement('child').getAttribute('data-status-root-id')).toBe('opener');
    longPress('child');
    expect(sheetButtons()).not.toContain('Move to top');
    clickSheet('Settle');
    act(() => heading('Settled').click());
    expect(
      container.querySelector('[data-status-area="settled"][data-status-row-id="child"]')
    ).not.toBeNull();
    expect(currentHost.chats.find((chat) => chat.id === 'opener')?.settledAt).toBeUndefined();
  });

  it('offers Later on a Later row so its wake-up can be moved', () => {
    render({ chats: [item({ id: 'later', snoozedUntil: NOW + 3 * HOUR })], sections: [] });
    act(() => heading('Later').click());
    longPress('later');
    expect(sheetButtons()).toEqual(expect.arrayContaining(['Move to Focus', 'Later', 'Settle']));
  });

  it('gives a read-only member no status swipes, and no pin where pins cannot land', () => {
    render({ chats: [item({ id: 'row' })], sections: [] }, { writable: false });
    const actionsOf = () =>
      Array.from(
        rowElement('row').querySelectorAll<HTMLButtonElement>('[data-status-swipe-action]')
      ).map((button) => button.getAttribute('aria-label'));
    expect(actionsOf()).toEqual(['Pin']);
    render({ chats: [item({ id: 'row' })], sections: [] }, { writable: false, preferable: false });
    expect(actionsOf()).toEqual([]);
  });

  it('does not spin on a wake-up past the timer limit, which browsers fire at once', () => {
    const fakeSetTimeout = window.setTimeout;
    vi.spyOn(window, 'setTimeout').mockImplementation(((handler: () => void, delay?: number) =>
      fakeSetTimeout(handler, (delay ?? 0) > 2_147_483_647 ? 1 : delay)) as typeof setTimeout);
    let commits = 0;
    act(() => {
      root.render(
        <Provider store={createStore()}>
          <Profiler id="list" onRender={() => (commits += 1)}>
            <Harness
              initial={{
                chats: [item({ id: 'pinned', isPinned: true, snoozedUntil: NOW + 30 * DAY })],
                sections: [],
              }}
              groupBy="project"
            />
          </Profiler>
        </Provider>
      );
    });
    const settled = commits;
    for (let step = 0; step < 50; step += 1) act(() => vi.advanceTimersByTime(100));
    expect(commits - settled).toBeLessThan(3);
    vi.restoreAllMocks();
  });

  it('cancels a drop released away from any slot', () => {
    render({
      chats: [item({ id: 'focus-a', orderKey: '80' }), item({ id: 'old', settledAt: NOW })],
      sections: [],
    });
    act(() => heading('Settled').click());
    const focus = rowElement('focus-a');
    focus.getBoundingClientRect = () => ({ top: 0, height: 40, bottom: 40 }) as DOMRect;
    const dragged = rowElement('old');
    let under: Element | null = focus;
    document.elementFromPoint = () => under;
    pointer('pointerdown', dragged, 10, 300);
    act(() => vi.advanceTimersByTime(LIFT_DELAY_MS));
    pointer('pointermove', dragged, 10, 5);
    expect(container.querySelector('[data-status-drop-indicator]')).not.toBeNull();
    under = dragged;
    pointer('pointermove', dragged, 10, 300);
    pointer('pointerup', dragged, 10, 300);
    expect(
      container.querySelector('[data-status-area="settled"][data-status-row-id="old"]')
    ).not.toBeNull();
  });

  it('drags after a slow sideways start, and a second finger cancels the lift', () => {
    render({
      chats: [item({ id: 'a', orderKey: '80' }), item({ id: 'b', orderKey: '81' })],
      sections: [],
    });
    const a = rowElement('a');
    pointer('pointerdown', a, 10, 10);
    act(() => vi.advanceTimersByTime(LIFT_DELAY_MS));
    expect(a.style.boxShadow).not.toBe('');
    pointer('pointerdown', a, 50, 10, 2);
    expect(a.style.boxShadow).toBe('');
    pointer('pointerup', a, 10, 10);
    expect(sheetButtons()).toEqual([]);

    document.elementFromPoint = () => rowElement('b');
    pointer('pointerdown', a, 10, 10, 3);
    act(() => vi.advanceTimersByTime(LIFT_DELAY_MS));
    for (let x = 12; x <= 20; x += 2) pointer('pointermove', a, x, 10, 3);
    expect(container.querySelector('[data-status-drop-indicator]')).not.toBeNull();
    pointer('pointerup', a, 20, 10, 3);
    expect(rowTitles()).toEqual(['b', 'a']);

    const moved = rowElement('a');
    document.elementFromPoint = () => rowElement('b');
    rowElement('b').getBoundingClientRect = () => ({ top: 0, height: 40, bottom: 40 }) as DOMRect;
    pointer('pointerdown', moved, 10, 60, 4);
    act(() => vi.advanceTimersByTime(LIFT_DELAY_MS));
    pointer('pointermove', moved, 10, 5, 4);
    pointer('pointerup', moved, 10, 5, 4);
    expect(rowTitles()).toEqual(['a', 'b']);
  });

  it('opens the row menu on a context-menu request instead of the platform menu', () => {
    render({ chats: [item({ id: 'row' })], sections: [] });
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => {
      rowElement('row').dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(sheetButtons()).toContain('Settle');
  });

  it('shows unread status on rows and only the conversation count on folded Later and Settled', () => {
    render({
      chats: [
        item({ id: 'woken', snoozedUntil: NOW - 60_000, lastReadAt: NOW - HOUR }),
        item({ id: 'l1', snoozedUntil: NOW + HOUR }),
        item({ id: 'l2', snoozedUntil: NOW + 2 * HOUR, lastReadAt: NOW - 2 * HOUR }),
        item({ id: 's1', settledAt: NOW, lastReadAt: NOW - 2 * HOUR }),
      ],
      sections: [],
    });
    expect(rowElement('woken').querySelector('[data-unread-dot]')).toBeNull();
    expect(rowElement('woken').querySelector('[data-woken-mark]')).not.toBeNull();
    for (const [title, count, unreadRow] of [
      ['Later', 2, 'l2'],
      ['Settled', 1, 's1'],
    ] as const) {
      const toggle = heading(title);
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.textContent).toContain(`${title}${count}`);
      expect(toggle.querySelector('[aria-label="Unread messages"]')).toBeNull();
      act(() => toggle.click());
      expect(rowElement(unreadRow).querySelector('[data-unread-dot]')).not.toBeNull();
    }
  });

  it('asks before deleting a pin section and keeps section menus to the Status grouping', () => {
    const host = {
      chats: [item({ id: 'a', isPinned: true, pinSectionId: 'first', orderKey: '80' })],
      sections: [{ id: 'first', name: 'First', orderKey: '80' }],
    };
    render(host);
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-status-section-menu="first"]')!.click()
    );
    clickSheet('Delete Section');
    expect(currentHost.sections).toHaveLength(1);
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).filter(
      (button) => button.textContent?.trim() === 'Delete Section'
    );
    act(() => confirm.at(-1)!.click());
    expect(currentHost.sections).toHaveLength(0);

    render(host, { groupBy: 'project' });
    expect(container.querySelector('[data-status-section-menu]')).toBeNull();
  });

  it('shows how many pinned rows the scope hid', () => {
    render(
      { chats: [item({ id: 'mine', isPinned: true })], sections: [] },
      { scopeHiddenCounts: { '': 2 } }
    );
    expect(text()).toContain('2 sessions hidden');
  });

  it('reorders pin sections from the section header menu', () => {
    render({
      chats: [
        item({ id: 'a', isPinned: true, pinSectionId: 'first', orderKey: '80' }),
        item({ id: 'b', isPinned: true, pinSectionId: 'second', orderKey: '80' }),
      ],
      sections: [
        { id: 'first', name: 'First', orderKey: '80' },
        { id: 'second', name: 'Second', orderKey: '81' },
      ],
    });
    expect(rowTitles()).toEqual(['a', 'b']);
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-status-section-menu="first"]')!.click()
    );
    expect(sheetButtons()).toEqual(
      expect.arrayContaining(['New Section…', 'Rename Section', 'Move down', 'Delete Section'])
    );
    expect(sheetButtons()).not.toContain('Move up');
    clickSheet('Move down');
    expect(rowTitles()).toEqual(['b', 'a']);
  });
});

describe('Settled in every grouping', () => {
  const projectChats = (): MobileConversationItem[] => [
    item({
      id: 'alpha-open',
      projectKey: 'p1',
      projectLabel: 'Alpha',
      latestMessageAt: NOW - HOUR,
    }),
    item({
      id: 'alpha-done',
      projectKey: 'p1',
      projectLabel: 'Alpha',
      settledAt: NOW - 2 * HOUR,
      latestMessageAt: NOW - 3 * HOUR,
      lastMessageAt: NOW - 3 * HOUR,
    }),
    item({
      id: 'beta-done',
      projectKey: 'p2',
      projectLabel: 'Beta',
      settledAt: NOW - HOUR,
      latestMessageAt: NOW - 4 * HOUR,
      lastMessageAt: NOW - 4 * HOUR,
    }),
    item({
      id: 'beta-quiet',
      projectKey: 'p2',
      projectLabel: 'Beta',
      latestMessageAt: NOW - 8 * DAY,
      lastMessageAt: NOW - 8 * DAY,
    }),
    item({ id: 'pinned-done', isPinned: true, settledAt: NOW }),
  ];
  const listed = () =>
    Array.from(container.querySelectorAll('[data-chat-row-id]')).map(
      (row) => row.getAttribute('data-chat-row-id') ?? ''
    );

  for (const groupBy of ['project', 'date', 'none'] as const) {
    it(`gathers settled conversations at the end of the ${groupBy} list, collapsed`, () => {
      render({ chats: projectChats(), sections: [] }, { groupBy });
      expect(listed()).toEqual(expect.arrayContaining(['alpha-open', 'beta-quiet']));
      expect(listed()).not.toContain('alpha-done');
      expect(listed()).not.toContain('beta-done');
      const toggle = heading('Settled');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.textContent).toContain('Settled3');
      act(() => toggle.click());
      // Newest settle first, after every other section.
      expect(listed().slice(-3)).toEqual(['pinned-done', 'beta-done', 'alpha-done']);
      // The section mixes projects, so its rows name theirs (the in-project list has one).
      if (groupBy !== 'none') expect(rowElement('beta-done').textContent).toContain('Beta');
    });
  }

  it.each(['project', 'date', 'none', 'status'] as const)(
    'keeps the active child visible and offers Settle in %s',
    (groupBy) => {
      render(
        {
          chats: [
            item({ id: 'parent', settledAt: NOW }),
            item({ id: 'child', openedBySessionId: 'parent', openedByRowSessionId: 'parent' }),
          ],
          sections: [],
        },
        { groupBy }
      );
      expect(listed()).toEqual(['child']);
      const settle = container.querySelector<HTMLButtonElement>(
        '[data-chat-row-id="child"] [aria-label="Settle"]'
      )!;
      act(() => settle.click());
      expect(heading('Settled').textContent).toContain('Settled2');
      act(() => heading('Settled').click());
      const done = container.querySelectorAll('[data-status-area="settled"][data-status-row-id]');
      expect(Array.from(done, (row) => row.getAttribute('data-status-row-id'))).toEqual([
        'parent',
        'child',
      ]);
      expect(done[1]?.querySelector('[aria-label="Archive"]')).not.toBeNull();
    }
  );

  it('offers the Status grouping Settled actions there', () => {
    render({ chats: projectChats(), sections: [] }, { groupBy: 'project' });
    act(() => heading('Settled').click());
    const actions = Array.from(
      rowElement('alpha-done').querySelectorAll<HTMLButtonElement>('[data-status-swipe-action]')
    ).map((button) => button.getAttribute('aria-label'));
    expect(actions).toEqual(['Pin', 'Archive', 'Focus']);
    longPress('alpha-done');
    expect(sheetButtons()).toEqual(
      expect.arrayContaining(['Move to Focus', 'Later', 'Pin Session', 'Archive Session'])
    );
    clickSheet('Move to Focus');
    // Back in its project's section; Settled keeps only the other one.
    expect(currentHost.chats.find((chat) => chat.id === 'alpha-done')?.focusRestoredAt).toBe(NOW);
    expect(heading('Settled').textContent).toContain('Settled2');
    expect(
      container.querySelector('[data-chat-row-id="alpha-done"]:not([data-status-row-id])')
    ).not.toBeNull();
  });
});

describe('pinned rows, parents and nested drags', () => {
  it('settles a pinned row from its menu, which unpins it', () => {
    render({ chats: [item({ id: 'pin', isPinned: true }), item({ id: 'f' })], sections: [] });
    longPress('pin');
    clickSheet('Settle');
    const pin = currentHost.chats.find((chat) => chat.id === 'pin')!;
    expect(pin.isPinned).toBe(false);
    expect(pin.settledAt).toBe(NOW);
    act(() => heading('Settled').click());
    expect(
      container.querySelector('[data-status-area="settled"][data-status-row-id="pin"]')
    ).not.toBeNull();
  });

  it('leaves the place of a nested conversation to its parent, but still settles and restores it', () => {
    render({
      chats: [
        item({ id: 'parent', isPinned: true, pinSectionId: 'work' }),
        // What an earlier version stored for it no longer places it.
        item({
          id: 'child',
          isPinned: true,
          openedByRowSessionId: 'parent',
          snoozedUntil: NOW + HOUR,
        }),
      ],
      sections: [{ id: 'work', name: 'Work', orderKey: '80' }],
    });
    expect(rowElement('child').getAttribute('data-status-section')).toBe('work');
    expect(rowElement('child').querySelector('[aria-label="pinned"]')).toBeNull();
    longPress('child');
    const offered = sheetButtons();
    expect(offered).toContain('Settle');
    for (const label of [
      'Later',
      'Move to Focus',
      'Pin Session',
      'Unpin Session',
      'Move to Section',
    ])
      expect(offered).not.toContain(label);
    clickSheet('Settle');
    act(() => heading('Settled').click());
    expect(
      container.querySelector('[data-status-area="settled"][data-status-row-id="child"]')
    ).not.toBeNull();
  });

  it('offers a settled child Move to Focus, which returns it to its parent', () => {
    render({
      chats: [
        item({ id: 'parent', isPinned: true, pinSectionId: 'work' }),
        item({ id: 'child', openedByRowSessionId: 'parent', settledAt: NOW }),
      ],
      sections: [{ id: 'work', name: 'Work', orderKey: '80' }],
    });
    act(() => heading('Settled').click());
    longPress('child');
    expect(sheetButtons()).not.toContain('Later');
    clickSheet('Move to Focus');
    expect(
      container.querySelector('[data-status-section="work"][data-status-row-id="child"]')
    ).not.toBeNull();
  });

  it.each([
    ['until the write reads back', true],
    ['once written', false],
  ])('moves a parent to a section with its nested children %s', (_, holdWrites) => {
    render({
      chats: [
        item({ id: 'parent', orderKey: '80' }),
        item({ id: 'child', openedByRowSessionId: 'parent' }),
      ],
      sections: [{ id: 'work', name: 'Work', orderKey: '80' }],
      holdWrites,
    });
    longPress('parent');
    clickSheet('Move to Section');
    clickSheet('Work');
    for (const id of ['parent', 'child'])
      expect(rowElement(id).getAttribute('data-status-section')).toBe('work');
    expect(rowElement('child').getAttribute('data-status-root-id')).toBe('parent');
  });

  it('swipes Settle in both named and default sections', () => {
    render({
      chats: [
        item({ id: 'default-pin', isPinned: true }),
        item({ id: 'named-pin', isPinned: true, pinSectionId: 'work', orderKey: '80' }),
      ],
      sections: [{ id: 'work', name: 'Work', orderKey: '80' }],
    });
    const actionsOf = (id: string) =>
      Array.from(
        rowElement(id).querySelectorAll<HTMLButtonElement>('[data-status-swipe-action]')
      ).map((button) => button.getAttribute('aria-label'));
    expect(actionsOf('default-pin')).toEqual(['Unpin', 'Settle']);
    expect(actionsOf('named-pin')).toEqual(['Pin', 'Settle']);
  });

  it('sets, changes and detaches a parent from the row menu', () => {
    render({
      chats: [
        item({ id: 'opener', orderKey: '80' }),
        item({ id: 'child', openedBySessionId: 'opener', openedByRowSessionId: 'opener' }),
      ],
      sections: [],
    });
    longPress('opener');
    expect(sheetButtons()).toContain('Set parent conversation…');
    expect(sheetButtons()).not.toContain('Detach as standalone');
    act(() => document.body.click());
    render({
      chats: [
        item({ id: 'opener', orderKey: '80' }),
        item({ id: 'child', openedBySessionId: 'opener', openedByRowSessionId: 'opener' }),
      ],
      sections: [],
    });
    longPress('child');
    expect(sheetButtons()).toContain('Change parent conversation…');
    clickSheet('Detach as standalone');
    expect(rowElement('child').getAttribute('data-status-root-id')).toBe('child');
  });

  it('does not drag a nested conversation out from under its parent', () => {
    render({
      chats: [
        item({ id: 'pin', isPinned: true }),
        item({ id: 'opener', orderKey: '80' }),
        item({ id: 'child', openedBySessionId: 'opener', openedByRowSessionId: 'opener' }),
      ],
      sections: [],
    });
    const target = rowElement('pin');
    target.getBoundingClientRect = () => ({ top: 0, height: 40, bottom: 40 }) as DOMRect;
    document.elementFromPoint = () => target;
    const dragged = rowElement('child');
    pointer('pointerdown', dragged, 10, 300);
    act(() => vi.advanceTimersByTime(LIFT_DELAY_MS));
    pointer('pointermove', dragged, 10, 100);
    pointer('pointermove', dragged, 10, 30);
    expect(container.querySelector('[data-status-drop-indicator]')).toBeNull();
    pointer('pointerup', dragged, 10, 30);
    expect(currentHost.chats.find((chat) => chat.id === 'child')?.isPinned).toBeUndefined();
    expect(rowElement('child').getAttribute('data-status-area')).toBe('focus');
  });

  it('disables the active section in Move to Section, moves a Focus row, and creates a new section', async () => {
    render({
      chats: [
        item({ id: 'default-pin', isPinned: true }),
        item({ id: 'work-pin', isPinned: true, pinSectionId: 'work', orderKey: '80' }),
        item({ id: 'focus-row', orderKey: '81' }),
      ],
      sections: [{ id: 'work', name: 'Work', orderKey: '80' }],
    });

    longPress('default-pin');
    clickSheet('Move to Section');
    expect(
      Array.from(document.querySelectorAll<HTMLButtonElement>('[data-test-sheet] button')).find(
        (button) => button.textContent?.trim() === 'Pinned'
      )?.disabled
    ).toBe(true);
    expect(
      Array.from(document.querySelectorAll<HTMLButtonElement>('[data-test-sheet] button')).find(
        (button) => button.textContent?.trim() === 'Work'
      )?.disabled
    ).toBe(false);
    act(() => document.body.click());

    longPress('work-pin');
    clickSheet('Move to Section');
    expect(
      Array.from(document.querySelectorAll<HTMLButtonElement>('[data-test-sheet] button')).find(
        (button) => button.textContent?.trim() === 'Work'
      )?.disabled
    ).toBe(true);
    expect(
      Array.from(document.querySelectorAll<HTMLButtonElement>('[data-test-sheet] button')).find(
        (button) => button.textContent?.trim() === 'Pinned'
      )?.disabled
    ).toBe(false);
    act(() => document.body.click());

    longPress('focus-row');
    clickSheet('Move to Section');
    expect(
      Array.from(document.querySelectorAll<HTMLButtonElement>('[data-test-sheet] button')).find(
        (button) => button.textContent?.trim() === 'Pinned'
      )?.disabled
    ).toBe(false);
    expect(
      Array.from(document.querySelectorAll<HTMLButtonElement>('[data-test-sheet] button')).find(
        (button) => button.textContent?.trim() === 'Work'
      )?.disabled
    ).toBe(false);
    clickSheet('Work');
    expect(currentHost.chats.find((chat) => chat.id === 'focus-row')).toMatchObject({
      isPinned: true,
      pinSectionId: 'work',
    });

    longPress('focus-row');
    clickSheet('Move to Section');
    clickSheet('New Section…');
    const input = document.querySelector<HTMLInputElement>('[data-test-sheet] input')!;
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setValue?.call(input, 'Triage');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = input.closest('form')!;
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    const created = currentHost.sections.find((section) => section.name === 'Triage');
    expect(created).toBeDefined();
    expect(currentHost.chats.find((chat) => chat.id === 'focus-row')).toMatchObject({
      isPinned: true,
      pinSectionId: created!.id,
    });
  });
});

describe('phone Later sheet and Undo', () => {
  it('mounts the list and picks a Later preset under zh_CN without Intl RangeError', () => {
    const zhI18n = createTestI18n({ language: 'zh_CN' });
    act(() => {
      root.render(
        withTestI18n(
          <Provider store={createStore()}>
            <Harness initial={{ chats: [item({ id: 'focus-a', orderKey: '80' })], sections: [] }} />
          </Provider>,
          zhI18n
        )
      );
    });
    longPress('focus-a');
    clickSheet('Later');
    const oneHour = document.querySelector<HTMLButtonElement>('[data-later-preset="oneHour"]');
    expect(oneHour).not.toBeNull();
    act(() => oneHour!.click());
    expect(currentHost.chats[0]?.snoozedUntil).toBe(NOW + LIFT_DELAY_MS + HOUR);
    act(() => heading('Later').click());
    expect(
      container.querySelector('[data-status-area="later"][data-status-row-id="focus-a"]')
    ).not.toBeNull();

    const formatZhProduct = presetTimeFormatter('zh_CN', NOW);
    const formatZhBcp47 = presetTimeFormatter('zh-CN', NOW);
    expect(formatZhProduct(NOW + HOUR)).toBe(formatZhBcp47(NOW + HOUR));
    expect(formatZhProduct(NOW + 2 * DAY)).toBe(formatZhBcp47(NOW + 2 * DAY));
  });

  it('refuses a custom time that is not in the future', () => {
    expect(resolveCustomLaterTime('2026-11-21T09:00', Date.parse('2026-11-21T10:00'))).toBeNull();
    expect(resolveCustomLaterTime('', NOW)).toBeNull();
    const future = resolveCustomLaterTime('2026-11-22T09:00', Date.parse('2026-11-21T10:00'));
    expect(future).toBe(Date.parse('2026-11-22T09:00'));
  });

  it('Undo restores exactly the conversations the action changed', () => {
    const before = new Map([
      ['root', { snoozedUntil: NOW + HOUR, settledAt: undefined, focusRestoredAt: undefined }],
      ['opened', { snoozedUntil: undefined, settledAt: undefined, focusRestoredAt: 5 }],
    ]);
    const after = new Map([
      ['root', { snoozedUntil: undefined, settledAt: NOW, focusRestoredAt: undefined }],
      ['opened', { snoozedUntil: undefined, settledAt: undefined, focusRestoredAt: 5 }],
    ]);
    expect(planStatusUndo(before, after)).toEqual([
      { sessionId: 'root', patch: before.get('root') },
    ]);
  });

  it('Undo of a settled pin pins it again in its section', () => {
    const before = statusFieldsOf({ isPinned: true, pinSectionId: 'work', orderKey: '80' });
    const after = statusFieldsOf({ settledAt: NOW, orderKey: '80' });
    const [write] = planStatusUndo(new Map([['pin', before]]), new Map([['pin', after]]));
    expect(write?.patch).toMatchObject({
      isPinned: true,
      pinSectionId: 'work',
      settledAt: undefined,
    });
  });

  it('Archive Undo emits a 5s toast, restores root + opened sessions idempotently, and guards workspace switches', async () => {
    const docs = new Map<string, { meta: Partial<SessionMeta> }>([
      ['session-root', { meta: { id: 'root' as SessionId, isArchived: false } }],
      [
        'session-tab',
        {
          meta: {
            id: 'tab' as SessionId,
            parentSessionId: 'root' as SessionId,
            isArchived: false,
          },
        },
      ],
      ['session-opened', { meta: { id: 'opened' as SessionId, isArchived: false } }],
    ]);
    const runtime = {
      repo: {
        getDocMeta: async (roomId: string) => docs.get(roomId),
      },
      readSessionOperationTargets: async () =>
        [
          docs.get('session-root')!.meta,
          docs.get('session-tab')!.meta,
          docs.get('session-opened')!.meta,
        ] as [SessionMeta, ...SessionMeta[]],
    } as unknown as WorkspaceRuntime;

    const runtimeStore = (() => {
      let current: WorkspaceRuntime | null = runtime;
      return {
        get: ((target: unknown) =>
          target === activeWorkspaceRuntimeAtom ? current : null) as ReturnType<
          typeof createStore
        >['get'],
        setRuntime: (next: WorkspaceRuntime | null) => {
          current = next;
        },
      };
    })();

    const added: Array<{ timeout?: number; actionProps?: { onClick?: () => void } }> = [];
    const addSpy = vi.spyOn(toastManager, 'add').mockImplementation((opts) => {
      added.push(opts as { timeout?: number; actionProps?: { onClick?: () => void } });
      return String(opts.id ?? 'toast');
    });
    const closeSpy = vi.spyOn(toastManager, 'close').mockImplementation(() => undefined);

    try {
      const restored: string[] = [];
      await runArchiveActionWithUndo({
        store: runtimeStore,
        sessionId: 'root' as SessionId,
        options: { includeOpenedSessions: true },
        archiveSession: async () => {
          docs.get('session-root')!.meta.isArchived = true;
          docs.get('session-tab')!.meta.isArchived = true;
          docs.get('session-opened')!.meta.isArchived = true;
        },
        restoreSession: async (id) => {
          restored.push(id);
        },
        notice: 'Session archived',
        undoLabel: 'Undo',
      });

      expect(added).toHaveLength(1);
      expect(added[0]?.timeout).toBe(5_000);

      // Clicking Undo twice restores root first, then opened session, once only.
      added[0]?.actionProps?.onClick?.();
      added[0]?.actionProps?.onClick?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(restored).toEqual(['root', 'opened']);

      // Uncommitted pending creation neither crashes nor emits an Undo toast.
      const pendingRuntime = {
        ...runtime,
        pendingSends: { hasPendingCreation: (id: SessionId) => id === ('pending' as SessionId) },
        readSessionOperationTargets: vi.fn(async () => {
          throw new Error('Session metadata missing for pending');
        }),
      } as unknown as WorkspaceRuntime;
      runtimeStore.setRuntime(pendingRuntime);
      const cancelArchive = vi.fn(async () => undefined);
      await runArchiveActionWithUndo({
        store: runtimeStore,
        sessionId: 'pending' as SessionId,
        archiveSession: cancelArchive,
        restoreSession: async () => undefined,
        notice: 'Session archived',
        undoLabel: 'Undo',
      });
      expect(cancelArchive).toHaveBeenCalledTimes(1);
      expect(added).toHaveLength(1);

      // Switching workspace before Undo click turns Undo into a safe no-op.
      docs.get('session-root')!.meta.isArchived = false;
      runtimeStore.setRuntime(runtime);
      const staleRestore = vi.fn(async () => undefined);
      await runArchiveActionWithUndo({
        store: runtimeStore,
        sessionId: 'root' as SessionId,
        options: { includeOpenedSessions: false },
        archiveSession: async () => {
          docs.get('session-root')!.meta.isArchived = true;
        },
        restoreSession: staleRestore,
        notice: 'Session archived',
        undoLabel: 'Undo',
      });
      expect(added).toHaveLength(2);
      runtimeStore.setRuntime(pendingRuntime);
      added[1]?.actionProps?.onClick?.();
      await Promise.resolve();
      expect(staleRestore).not.toHaveBeenCalled();
    } finally {
      addSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });

  it('Settle Undo isolates single-session scope and continues restoring after a partial failure', async () => {
    const docs = new Map<string, { meta: Partial<SessionMeta> }>([
      ['session-root', { meta: { id: 'root' as SessionId, isPinned: true, pinSectionId: 'work' } }],
      ['session-opened', { meta: { id: 'opened' as SessionId } }],
    ]);
    const runtime = {
      repo: {
        getDocMeta: async (roomId: string) => docs.get(roomId),
      },
      readSessionOperationTargets: async () =>
        [docs.get('session-root')!.meta, docs.get('session-opened')!.meta] as [
          SessionMeta,
          ...SessionMeta[],
        ],
    } as unknown as WorkspaceRuntime;

    const runtimeStore = {
      get: ((target: unknown) =>
        target === activeWorkspaceRuntimeAtom ? runtime : null) as ReturnType<
        typeof createStore
      >['get'],
    };

    const added: Array<{ timeout?: number; actionProps?: { onClick?: () => void } }> = [];
    const addSpy = vi.spyOn(toastManager, 'add').mockImplementation((opts) => {
      added.push(opts as { timeout?: number; actionProps?: { onClick?: () => void } });
      return String(opts.id ?? 'toast');
    });
    const closeSpy = vi.spyOn(toastManager, 'close').mockImplementation(() => undefined);

    try {
      const errors: unknown[] = [];
      const applied: Array<{ id: string; patch: Record<string, unknown> }> = [];
      await runStatusActionWithUndo({
        store: runtimeStore,
        sessionId: 'root' as SessionId,
        includeOpenedSessions: true,
        run: async () => {
          docs.get('session-root')!.meta = { id: 'root' as SessionId, settledAt: NOW };
          docs.get('session-opened')!.meta = { id: 'opened' as SessionId, settledAt: NOW };
        },
        updateSessionMetadata: async (id, patch) => {
          applied.push({ id, patch });
          if (id === ('root' as SessionId)) throw new Error('transient root failure');
        },
        notice: 'Session settled',
        undoLabel: 'Undo',
        onError: (err) => errors.push(err),
      });

      expect(added).toHaveLength(1);
      expect(added[0]?.timeout).toBe(5_000);
      added[0]?.actionProps?.onClick?.();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // Even though root failed, opened was still attempted and the error surfaced.
      expect(applied.map((entry) => entry.id)).toEqual(['root', 'opened']);
      expect(applied[0]?.patch).toMatchObject({ isPinned: true, pinSectionId: 'work' });
      expect(errors).toHaveLength(1);
    } finally {
      addSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });
});

describe('cross-platform parity invariants', () => {
  const listed = () =>
    Array.from(container.querySelectorAll('[data-chat-row-id]')).map(
      (row) => row.getAttribute('data-chat-row-id') ?? ''
    );

  it.each(['project', 'date', 'none'] as const)(
    'extracts Later before Settled with countdown icon in %s mode and hides empty named pins in none',
    (groupBy) => {
      render(
        {
          chats: [
            item({
              id: 'active',
              projectKey: 'p1',
              projectLabel: 'Alpha',
              latestMessageAt: NOW - HOUR,
            }),
            item({
              id: 'later-parent',
              projectKey: 'p2',
              projectLabel: 'Beta',
              snoozedUntil: NOW + 3 * HOUR,
            }),
            item({
              id: 'later-child',
              projectKey: 'p2',
              projectLabel: 'Beta',
              openedBySessionId: 'later-parent',
              openedByRowSessionId: 'later-parent',
              snoozedUntil: NOW + 5 * HOUR,
            }),
            item({
              id: 'later-waiting-child',
              projectKey: 'p2',
              projectLabel: 'Beta',
              openedBySessionId: 'later-parent',
              openedByRowSessionId: 'later-parent',
              isWaitingPermission: true,
            }),
            item({
              id: 'settled',
              projectKey: 'p1',
              projectLabel: 'Alpha',
              settledAt: NOW,
            }),
          ],
          sections: [{ id: 'empty-sec', name: 'Empty Section', orderKey: '80' }],
        },
        { groupBy }
      );

      if (groupBy === 'none') {
        expect(text()).not.toContain('Empty Section');
      } else {
        expect(text()).toContain('Empty Section');
      }

      // Active row and permission-waiting child remain visible; snoozed rows leave for Later.
      expect(listed()).toEqual(expect.arrayContaining(['active', 'later-waiting-child']));
      expect(listed()).not.toContain('later-parent');
      expect(listed()).not.toContain('later-child');

      const laterHeading = heading('Later');
      expect(laterHeading.getAttribute('aria-expanded')).toBe('false');
      expect(laterHeading.textContent).toContain('Later2');
      // Later appears immediately before Settled.
      const headings = Array.from(container.querySelectorAll('button[aria-expanded]')).map(
        (button) => button.textContent?.trim() ?? ''
      );
      expect(headings.slice(-2)[0]).toContain('Later');
      expect(headings.slice(-1)[0]).toContain('Settled');

      act(() => laterHeading.click());
      const parentRow = rowElement('later-parent');
      expect(parentRow.querySelector('[data-snooze-countdown] svg')).not.toBeNull();
      expect(parentRow.textContent).toContain('3h');
      if (groupBy === 'none') {
        expect(parentRow.textContent).not.toContain('Beta');
      } else {
        expect(parentRow.textContent).toContain('Beta');
      }
      // Child following snoozed parent does not duplicate countdown.
      expect(rowElement('later-child').querySelector('[data-snooze-countdown]')).toBeNull();

      // Long-press menu works on Later row in non-status modes.
      longPress('later-parent');
      expect(sheetButtons()).toContain('Move to Focus');
      clickSheet('Move to Focus');
      expect(currentHost.chats.find((chat) => chat.id === 'later-parent')?.focusRestoredAt).toBe(
        NOW
      );
    }
  );

  it('caps Pinned rows at five behind Show more / Show less and hides pinned/tiers/idle when archived', () => {
    const pinned = Array.from({ length: 7 }, (_, index) =>
      item({ id: `pin-${index}`, isPinned: true, orderKey: `8${index}` })
    );
    render({ chats: pinned, sections: [] }, { groupBy: 'project' });
    expect(listed()).toHaveLength(5);
    const showMore = container.querySelector<HTMLButtonElement>('[data-chat-list-preview-toggle]')!;
    expect(showMore).not.toBeNull();
    act(() => showMore.click());
    expect(listed()).toHaveLength(7);
    const showLess = container.querySelector<HTMLButtonElement>(
      '[data-chat-list-preview-collapse]'
    )!;
    expect(showLess).not.toBeNull();
    act(() => showLess.click());
    expect(listed()).toHaveLength(5);

    // Archived mode skips Pinned, Focus/Later/Settled, and idle marks even in status mode.
    act(() => {
      root.render(
        withTestI18n(
          <Provider store={createStore()}>
            <MobileChatList
              chats={[
                item({
                  id: 'arch-pin',
                  isPinned: true,
                  snoozedUntil: NOW + HOUR,
                  latestMessageAt: NOW - 10 * DAY,
                }),
              ]}
              groupBy="status"
              archived
              pinSections={[{ id: 'work', name: 'Work', orderKey: '80' }]}
              pinSectionsLoaded
            />
          </Provider>
        )
      );
    });
    expect(listed()).toEqual(['arch-pin']);
    expect(text()).not.toContain('Pinned');
    expect(text()).not.toContain('Work');
    expect(text()).not.toContain('Focus');
    expect(text()).not.toContain('Later');
    expect(text()).not.toContain('Settled');
    expect(container.querySelector('[data-idle-mark]')).toBeNull();
  });

  it('renders a dimmed placeholder parent in Settled without counting it and opens the real parent', () => {
    const onSelect = vi.fn();
    const chats: MobileConversationItem[] = [
      item({ id: 'parent', title: 'Live parent' }),
      item({
        id: 'done-1',
        title: 'Settled child 1',
        openedByRowSessionId: 'parent',
        settledAt: NOW - 1000,
      }),
      item({
        id: 'done-2',
        title: 'Settled child 2',
        openedByRowSessionId: 'parent',
        settledAt: NOW - 2000,
      }),
    ];
    act(() => {
      root.render(
        withTestI18n(
          <Provider store={createStore()}>
            <MobileChatList
              chats={chats}
              groupBy="status"
              onSelect={onSelect}
              pinSections={[]}
              pinSectionsLoaded
              statusCommands={{
                run: async () => {},
                snooze: () => {},
                settle: () => {},
                moveToFocus: () => {},
                report: () => {},
              }}
            />
          </Provider>
        )
      );
    });
    expect(heading('Settled').textContent).toContain('Settled2');
    act(() => heading('Settled').click());
    const placeholder = container.querySelector<HTMLButtonElement>(
      '[data-placeholder-for="parent"]'
    )!;
    expect(placeholder).not.toBeNull();
    expect(placeholder.getAttribute('aria-label')).toContain('not settled yet');
    expect(placeholder.closest('[data-status-swipe-row]')).toBeNull();
    act(() => placeholder.click());
    expect(onSelect).toHaveBeenCalledWith('parent');
    expect(listed()).toEqual(['parent', 'done-1', 'done-2']);
  });

  it('renders section header More menus across active sections with Mark all as read, New chat, and Settled archive confirmation', () => {
    const onMarkSectionRead = vi.fn();
    const onArchiveSettled = vi.fn();
    const onNewChatInProject = vi.fn();
    const chats: MobileConversationItem[] = [
      item({
        id: 'proj-unread',
        kind: 'local',
        projectKey: 'm1:p1',
        projectLabel: 'Alpha',
        hasUnreadMessages: true,
      }),
      item({
        id: 'done-old',
        settledAt: NOW - 40 * DAY,
        latestMessageAt: NOW - 40 * DAY,
      }),
    ];
    act(() => {
      root.render(
        withTestI18n(
          <Provider store={createStore()}>
            <MobileChatList
              chats={chats}
              groupBy="project"
              onMarkSectionRead={onMarkSectionRead}
              onArchiveSettled={onArchiveSettled}
              onNewChatInProject={onNewChatInProject}
              canCreateChat
              pinSections={[]}
              pinSectionsLoaded
              statusCommands={{
                run: async () => {},
                snooze: () => {},
                settle: () => {},
                moveToFocus: () => {},
                report: () => {},
              }}
            />
          </Provider>
        )
      );
    });
    const projectMenuBtn = container.querySelector<HTMLButtonElement>(
      '[data-section-menu="m1:p1"]'
    )!;
    expect(projectMenuBtn).not.toBeNull();
    act(() => projectMenuBtn.click());
    expect(sheetButtons()).toEqual(expect.arrayContaining(['New chat', 'Mark all as read']));
    clickSheet('Mark all as read');
    expect(onMarkSectionRead).toHaveBeenCalledWith(['proj-unread']);

    act(() => projectMenuBtn.click());
    clickSheet('New chat');
    expect(onNewChatInProject).toHaveBeenCalledWith({ kind: 'local', projectKey: 'm1:p1' });

    const settledMenuBtn = container.querySelector<HTMLButtonElement>(
      '[data-section-menu="status:settled"]'
    )!;
    expect(settledMenuBtn).not.toBeNull();
    act(() => settledMenuBtn.click());
    clickSheet('Archive all conversations');
    const confirmBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Archive'
    )!;
    act(() => confirmBtn.click());
    expect(onArchiveSettled).toHaveBeenCalledWith([{ id: 'done-old', settledAt: NOW - 40 * DAY }]);
  });
});
