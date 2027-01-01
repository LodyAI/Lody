// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import {
  getSessionRoomId,
  type MessageQueueItem,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';

import { MessageQueueDisplay } from '../src/components/sessions/message-queue';
import { currentWorkspaceIdAtom } from '../src/atoms';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { authTokenAtom, runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { setCanonicalWorkspaceTransportProvider } from '../src/providers/canonical-app-server-registry';
import type { PendingSessionSend } from '../src/lib/session-pending-sends';
import { initI18n } from '../src/i18n';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { useQueuedMessageComposerEdit } from '../src/components/sessions/message-queue/use-queued-message-composer-edit';
import {
  QUEUED_EDIT_RENEW_INTERVAL_MS,
  queuedRunConfigOf,
} from '../src/components/sessions/message-queue/queued-message-edit';

// Each variant resolves to a distinct URL so the test can tell the row's
// thumbnail from the full-size image the preview loads.
vi.mock('../src/lib/session-image-cache', () => ({
  getSessionImageBlobUrl: async ({ imageId, variant }: { imageId: string; variant: string }) =>
    `blob:${variant}/${imageId}`,
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGINAL_TASK = 'Refactor the message queue';

function makeItem(): MessageQueueItem {
  return {
    $cid: 'cid-0',
    task: ORIGINAL_TASK,
    userId: 'user-1',
    userTurnId: 'turn-0',
    timestamp: '2026-01-01T00:00:00.000Z',
    acpSessionConfig: {
      prompt: ORIGINAL_TASK,
      cliType: 'claude-code',
      agentType: 'claude-code',
    },
  } as unknown as MessageQueueItem;
}

/** Open a row's More menu and return its items by label. */
async function openRowMenu(row: ParentNode): Promise<Map<string, HTMLElement>> {
  await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="More"]')!.click());
  return new Map(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => [
      item.textContent!.trim(),
      item,
    ])
  );
}

describe('queued message editing commits', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let started: string[];

  beforeEach(async () => {
    await initI18n('en');
    started = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  it('offers Send for each retained row while idle and sends only the selected row', async () => {
    const sent: string[] = [];
    const items = ['B', 'C', 'D', 'E', 'F'].map((name) => ({
      ...makeItem(),
      $cid: `cid-${name}`,
      task: name,
      userTurnId: name,
      paused: true,
    }));
    function StoppedQueue() {
      const [queued, setQueued] = useState(items);
      return createElement(MessageQueueDisplay, {
        sessionId: 'session-test' as SessionId,
        items: queued,
        showSteerAction: true,
        sendWhileIdle: true,
        onRemove: () => {},
        onReorder: () => {},
        onEditStart: () => {},
        onSteer: (item) => {
          sent.push(item.task);
          setQueued((rows) => rows.filter((row) => row.$cid !== item.$cid));
        },
      });
    }
    await act(async () => root?.render(createElement(StoppedQueue)));
    const sends = container!.querySelectorAll<HTMLButtonElement>('[aria-label="Send"]');
    expect(sends).toHaveLength(5);
    expect(sent).toEqual([]);
    await act(async () => sends[1]!.click());
    expect(sent).toEqual(['C']);
    expect(container!.querySelectorAll('[aria-label="Send"]')).toHaveLength(4);
    for (const name of ['B', 'D', 'E', 'F']) expect(container!.textContent).toContain(name);
  });

  it('labels an active-turn row Steer only when native steering is available', async () => {
    const second = { ...makeItem(), $cid: 'cid-1', userTurnId: 'turn-1', task: 'Second' };
    const steered: string[] = [];
    const view = await renderQueue({
      items: [makeItem(), second],
      nativeSteerAvailable: true,
      sendWhileIdle: false,
      onSteer: (item, force) => {
        steered.push(force ? 'interrupt:' + item.$cid : item.$cid);
      },
    });
    const actions = [
      ...view.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Steer the active response with this message"]'
      ),
    ];
    expect(actions.map((button) => button.textContent)).toEqual(['Steer', 'Steer']);
    expect(actions.map((button) => button.getAttribute('data-variant'))).toEqual([
      'secondary',
      'secondary',
    ]);
    await act(async () => actions[1]!.click());
    expect(steered).toEqual(['cid-1']);
  });

  it('keeps only the primary action and More on a wide desktop row', async () => {
    const second = { ...makeItem(), $cid: 'cid-1', userTurnId: 'turn-1', task: 'Second' };
    const calls: string[] = [];
    const view = await renderQueue({
      items: [makeItem(), second],
      nativeSteerAvailable: true,
      sendWhileIdle: false,
      onSteer: (item, force) => void calls.push(`${force ? 'interrupt' : 'steer'}:${item.$cid}`),
      onRemove: (cid) => void calls.push(`remove:${cid}`),
      onReorder: (from, to) => void calls.push(`move:${from}:${to}`),
    });
    const [first, later] = view.querySelectorAll<HTMLElement>('[data-message-queue-row]');
    for (const row of [first!, later!]) {
      expect(
        [...row.querySelectorAll('button')].map((button) => button.getAttribute('aria-label'))
      ).toEqual(['Drag to reorder', 'Steer the active response with this message', 'More']);
    }

    // Steer stays outside, so the menu never repeats it; only the head can interrupt.
    const firstMenu = await openRowMenu(first!);
    expect([...firstMenu.keys()]).toEqual(['Send now', 'Message details', 'Edit', 'Delete']);
    await act(async () => firstMenu.get('Send now')!.click());
    const laterMenu = await openRowMenu(later!);
    expect([...laterMenu.keys()]).toEqual(['Move to top', 'Message details', 'Edit', 'Delete']);
    await act(async () => laterMenu.get('Move to top')!.click());
    const again = await openRowMenu(later!);
    await act(async () => again.get('Delete')!.click());
    expect(calls).toEqual(['interrupt:cid-0', 'move:cid-1:cid-0', 'remove:cid-1']);
  });

  it('labels the interrupt-and-send fallback when native steering is unavailable', async () => {
    const second = { ...makeItem(), $cid: 'cid-1', userTurnId: 'turn-1', task: 'Second' };
    const steered: string[] = [];
    const view = await renderQueue({
      items: [makeItem(), second],
      nativeSteerAvailable: false,
      sendWhileIdle: false,
      onSteer: (item) => {
        steered.push(item.$cid);
      },
    });
    const fallback = view.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Interrupt the active response and send this message"]'
    );
    expect([...fallback].map((button) => button.textContent)).toEqual(['Send now']);
    expect(fallback[0]!.getAttribute('data-variant')).toBe('secondary');
    const [first, later] = view.querySelectorAll<HTMLElement>('[data-message-queue-row]');
    expect(
      first!.querySelector('[aria-label="Interrupt the active response and send this message"]')
    ).toBeTruthy();
    expect(later!.querySelector('[aria-label*="Steer"]')).toBeNull();
    expect(later!.querySelector('[aria-label*="Interrupt"]')).toBeNull();
    await act(async () => fallback[0]!.click());
    expect(steered).toEqual(['cid-0']);
  });

  it('shows a disabled Sending state without firing onSteer while pendingSendCid matches the row', async () => {
    const steered: string[] = [];
    const view = await renderQueue({
      showSteerAction: false,
      nativeSteerAvailable: false,
      sendWhileIdle: false,
      pendingSendCid: 'cid-0',
      onSteer: (item) => {
        steered.push(item.$cid);
      },
    });
    const sendingButton = view.querySelector<HTMLButtonElement>('[data-message-queue-sending]');
    expect(sendingButton).not.toBeNull();
    expect(sendingButton?.disabled).toBe(true);
    expect(sendingButton?.textContent).toContain('Sending…');
    expect(view.querySelector('[aria-label="Send"]')).toBeNull();
    await act(async () => sendingButton!.click());
    expect(steered).toEqual([]);
  });

  it('hides later-row steering and labels fallback when !isSessionActive gates native steering off', async () => {
    const isSessionActive = false;
    const nativeSteerAvailable = true;
    const second = { ...makeItem(), $cid: 'cid-1', userTurnId: 'turn-1', task: 'Second' };
    const view = await renderQueue({
      items: [makeItem(), second],
      nativeSteerAvailable: isSessionActive && nativeSteerAvailable,
      sendWhileIdle: false,
    });
    expect(
      view.querySelector('[aria-label="Interrupt the active response and send this message"]')
        ?.textContent
    ).toBe('Send now');
    const [first, later] = view.querySelectorAll<HTMLElement>('[data-message-queue-row]');
    expect(
      first!.querySelector('[aria-label="Steer the active response with this message"]')
    ).toBeNull();
    expect(later!.querySelector('[aria-label*="Steer"]')).toBeNull();
  });

  it('uses the interrupt-and-send label inside the touch More menu when steering falls back', async () => {
    await act(async () => {
      root?.render(
        createElement(
          ForceMobileLayoutProvider,
          { force: true },
          createElement(MessageQueueDisplay, {
            sessionId: 'session-test' as SessionId,
            items: [makeItem()],
            showSteerAction: true,
            nativeSteerAvailable: false,
            sendWhileIdle: false,
            onRemove: () => undefined,
            onReorder: () => undefined,
            onEditStart: () => undefined,
            onSteer: () => undefined,
            roomy: true,
          })
        )
      );
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[aria-label="More"]')!.click();
    });
    const action = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.includes('Send now')
    );
    expect(action).toBeTruthy();
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((item) =>
        item.textContent?.includes('Steer')
      )
    ).toBe(false);
  });

  it('renders dedicated scheduled rows in a final section without queue affordances', async () => {
    const opened: string[] = [];
    const cancelledRows: string[] = [];
    const items = [makeItem()];
    await act(async () => {
      root?.render(
        createElement(MessageQueueDisplay, {
          sessionId: 'session-test' as SessionId,
          items,
          scheduledItems: [
            {
              scheduleId: 'later',
              content: 'Later scheduled message',
              at: 30,
              timeZone: 'UTC',
              state: 'pending',
            },
            {
              scheduleId: 'earlier',
              content: 'Earlier scheduled message',
              at: 10,
              timeZone: 'UTC',
              state: 'failed',
            },
          ],
          onOpenScheduled: (item) => opened.push(item.scheduleId),
          onCancelScheduled: (item) => cancelledRows.push(item.scheduleId),
          onRemove: () => {},
          onReorder: () => {},
          onEditStart: () => {},
          onSteer: () => {},
        })
      );
    });
    expect(container!.textContent).toContain('Scheduled');
    const scheduledRows = [...container!.querySelectorAll<HTMLElement>('[data-scheduled-row]')];
    expect(scheduledRows.map((row) => row.title)).toEqual([
      'Earlier scheduled message',
      'Later scheduled message',
    ]);
    // Failure is marked on the time itself, never as a separate status column.
    expect(container!.textContent).not.toContain('Not sent');
    expect(container!.textContent).not.toContain('Pending');
    const timeButton = (row: HTMLElement) =>
      row.querySelector<HTMLButtonElement>('button[aria-label*="Edit scheduled time"]')!;
    expect(timeButton(scheduledRows[0]!).getAttribute('aria-label')).toContain('Not sent');
    expect(timeButton(scheduledRows[1]!).getAttribute('aria-label')).not.toContain('Not sent');
    for (const row of scheduledRows) {
      expect(row.querySelector('[aria-label="Drag to reorder"]')).toBeNull();
      expect(row.querySelector('[aria-label*="Steer"]')).toBeNull();
      expect(timeButton(row)).not.toBeNull();
    }
    await act(async () =>
      scheduledRows[0]!.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')!.click()
    );
    await act(async () =>
      scheduledRows[1]!
        .querySelector<HTMLButtonElement>('button[aria-label="Cancel scheduled message"]')!
        .click()
    );
    expect(opened).toEqual(['earlier']);
    expect(cancelledRows).toEqual(['later']);
  });

  it('routes the scheduled time to the time editor rather than details', async () => {
    const edited: string[] = [];
    const opened: string[] = [];
    await act(async () => {
      root?.render(
        createElement(MessageQueueDisplay, {
          sessionId: 'session-test' as SessionId,
          items: [],
          scheduledItems: [
            {
              scheduleId: 'scheduled-only',
              content: 'Send the weekly summary',
              at: Date.parse('2026-10-27T09:00:00Z'),
              timeZone: 'UTC',
              state: 'pending',
            },
          ],
          onOpenScheduled: (item) => opened.push(item.scheduleId),
          onEditScheduledTime: (item) => edited.push(item.scheduleId),
          onRemove: () => {},
          onReorder: () => {},
          onEditStart: () => {},
          onSteer: () => {},
        })
      );
    });
    const row = container!.querySelector<HTMLElement>('[data-scheduled-row]')!;
    const time = row.querySelector<HTMLButtonElement>('button[aria-label*="Edit scheduled time"]')!;
    expect(time.textContent).toContain('9:00');
    await act(async () => time.click());
    expect(edited).toEqual(['scheduled-only']);
    expect(opened).toEqual([]);
  });

  const renderQueue = async (props: Partial<Parameters<typeof MessageQueueDisplay>[0]> = {}) => {
    await act(async () => {
      root?.render(
        createElement(MessageQueueDisplay, {
          sessionId: 'session-test' as SessionId,
          items: [makeItem()],
          onRemove: () => undefined,
          onReorder: () => undefined,
          onEditStart: (item: MessageQueueItem) => {
            started.push(item.$cid);
          },
          onSteer: () => undefined,
          showSteerAction: true,
          ...props,
        })
      );
    });
    return container as HTMLDivElement;
  };

  it('keeps a removal busy through native id assignment and allows retry if the row remains', async () => {
    const drop = { ...makeItem(), $cid: 'pending:turn-0' };
    const keep = { ...makeItem(), $cid: 'cid-1', userTurnId: 'turn-1', task: 'Keep' };
    const removal = Promise.withResolvers<void>();
    const onRemove = () => removal.promise;
    const view = await renderQueue({ items: [drop, keep], onRemove });
    const buttons = () =>
      view.querySelectorAll<HTMLButtonElement>('[aria-label="Remove from queue"]');
    const mores = () => view.querySelectorAll<HTMLButtonElement>('[aria-label="More"]');
    expect(mores()).toHaveLength(2);
    const menu = await openRowMenu(view);
    await act(async () => menu.get('Delete')!.click());
    expect(buttons()[0]!.disabled).toBe(true);
    await renderQueue({ items: [makeItem(), keep], onRemove });
    expect(buttons()[0]!.getAttribute('aria-busy')).toBe('true');
    expect(buttons()[0]!.disabled).toBe(true);
    // The removing row shows its progress in place of More; its sibling stays usable.
    expect(buttons()).toHaveLength(1);
    expect(mores()).toHaveLength(1);
    expect(view.textContent).toContain(ORIGINAL_TASK);
    expect(view.textContent).toContain('Keep');
    // The session error handler reports failure and returns with the row intact.
    await act(async () => removal.resolve());
    expect(buttons()).toHaveLength(0);
    expect(mores()).toHaveLength(2);
  });

  it('starts a composer edit from the row without opening an inline editor', async () => {
    const view = await renderQueue();
    const menu = await openRowMenu(view);
    await act(async () => menu.get('Edit')!.click());
    expect(started).toEqual(['cid-0']);
    expect(view.querySelector('textarea')).toBeNull();
  });

  it('holds the edited row in place: dimmed, labelled, and without drag, steer or delete', async () => {
    const second = { ...makeItem(), $cid: 'cid-1', userTurnId: 'turn-1', task: 'Second' };
    const focused: string[] = [];
    const view = await renderQueue({
      items: [makeItem(), second],
      editingCid: 'cid-0',
      onFocusEdit: (item) => focused.push(item.$cid),
    });
    const [held, other] = view.querySelectorAll<HTMLElement>('[data-message-queue-row]');
    expect(held!.dataset.queueRowState).toBe('editing');
    expect(held!.textContent).toContain(ORIGINAL_TASK);
    expect(held!.querySelector('[aria-label="Drag to reorder"]')).toBeNull();
    expect(held!.querySelector('[aria-label="More"]')).toBeNull();
    expect(held!.querySelector('[aria-label*="Steer"]')).toBeNull();
    await act(async () => {
      held!.querySelector<HTMLButtonElement>('[aria-label="Editing in the composer"]')!.click();
    });
    expect(focused).toEqual(['cid-0']);
    // One edit at a time: the other row cannot start a second one.
    const otherMenu = await openRowMenu(other!);
    expect(otherMenu.get('Edit')!.getAttribute('aria-disabled')).toBe('true');
    expect(otherMenu.get('Delete')!.getAttribute('aria-disabled')).not.toBe('true');
  });

  it('fits the held state into the single touch action box', async () => {
    const focused: string[] = [];
    await act(async () => {
      root?.render(
        createElement(
          ForceMobileLayoutProvider,
          { force: true },
          createElement(MessageQueueDisplay, {
            sessionId: 'session-test' as SessionId,
            items: [makeItem()],
            editingCid: 'cid-0',
            onFocusEdit: (item: MessageQueueItem) => focused.push(item.$cid),
            onRemove: () => undefined,
            onReorder: () => undefined,
            onEditStart: () => undefined,
            onSteer: () => undefined,
            roomy: true,
          })
        )
      );
    });
    const row = container!.querySelector<HTMLElement>('[data-message-queue-row]')!;
    const held = row.querySelector<HTMLButtonElement>('[aria-label="Editing in the composer"]')!;
    // The glyph takes the More box's place; no text label competes for the 40 px column.
    expect(held.textContent).toBe('');
    expect(row.querySelector('[aria-label="More"]')).toBeNull();
    await act(async () => held.click());
    expect(focused).toEqual(['cid-0']);
  });

  it('shows the full message and how it will run in the details', async () => {
    const long = `${ORIGINAL_TASK} — and keep the cancellation tokens in the second pass.`;
    const item = {
      ...makeItem(),
      userName: 'Ada',
      task: long,
      acpSessionConfig: { ...makeItem().acpSessionConfig!, prompt: long, modelId: 'opus' },
    } as MessageQueueItem;
    const view = await renderQueue({
      items: [item],
      describeRunConfig: () => ({
        agentLabel: 'Claude Code',
        modelLabel: 'Opus',
        modeLabel: 'Plan',
        reasoningLabel: 'High',
      }),
    });
    const viewMenu = await openRowMenu(view);
    await act(async () => viewMenu.get('Message details')!.click());
    const details = document.querySelector<HTMLElement>('[data-queued-message-details]');
    expect(details).toBeTruthy();
    expect(details!.querySelector('[data-text-selectable]')!.textContent).toBe(long);
    for (const text of ['Ada', 'Claude Code', 'Opus', 'Plan', 'High'])
      expect(details!.textContent).toContain(text);
    await act(async () => {
      [...details!.querySelectorAll('button')]
        .find((button) => button.textContent?.trim() === 'Edit')!
        .click();
    });
    expect(started).toEqual(['cid-0']);

    const unlabeledExternalItem = {
      ...makeItem(),
      $cid: 'cid-external-default',
      userName: 'Ada',
      author: {
        v: 1,
        kind: 'external',
        source: 'artideck',
        artifact: 'document/spec',
      },
    } as unknown as MessageQueueItem;
    const unlabeledView = await renderQueue({ items: [unlabeledExternalItem] });
    expect(unlabeledView.textContent).toContain('[External message]');
    const unlabeledViewMenu = await openRowMenu(unlabeledView);
    await act(async () => unlabeledViewMenu.get('Message details')!.click());
    const unlabeledDetails = document.querySelector<HTMLElement>('[data-queued-message-details]');
    expect(unlabeledDetails?.textContent).toContain('External message · document/spec');
    expect(unlabeledDetails?.textContent).not.toContain('Ada');

    const labeledExternalItem = {
      ...makeItem(),
      $cid: 'cid-external-labeled',
      userName: 'Ada',
      author: {
        v: 1,
        kind: 'external',
        source: 'artideck',
        label: 'Artideck',
        artifact: 'document/spec',
      },
    } as unknown as MessageQueueItem;
    const labeledView = await renderQueue({ items: [labeledExternalItem] });
    expect(labeledView.textContent).toContain('[From Artideck]');
    const labeledViewMenu = await openRowMenu(labeledView);
    await act(async () => labeledViewMenu.get('Message details')!.click());
    const labeledDetails = document.querySelector<HTMLElement>('[data-queued-message-details]');
    expect(labeledDetails?.textContent).toContain('Artideck · document/spec');
    expect(labeledDetails?.textContent).not.toContain('Ada');
  });

  it('marks a row that runs differently, and leaves the hint out on phones', async () => {
    const describeRunConfig = () => ({ modelLabel: 'Opus', differenceTag: 'Opus · Plan' });
    let view = await renderQueue({ describeRunConfig });
    expect(view.querySelector('[data-queue-config-tag]')?.textContent).toBe('Opus · Plan');
    await act(async () => {
      root?.render(
        createElement(
          ForceMobileLayoutProvider,
          { force: true },
          createElement(MessageQueueDisplay, {
            sessionId: 'session-test' as SessionId,
            items: [makeItem()],
            onRemove: () => undefined,
            onReorder: () => undefined,
            onEditStart: () => undefined,
            onSteer: () => undefined,
            describeRunConfig,
            roomy: true,
          })
        )
      );
    });
    view = container as HTMLDivElement;
    expect(view.querySelector('[data-queue-config-tag]')).toBeNull();
  });
});

describe('queued message images', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let editsStarted: string[];

  beforeEach(async () => {
    await initI18n('en');
    editsStarted = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
  });

  it('keeps live pending and failed-send counts visible while folded', async () => {
    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'workspace-test' as WorkspaceId);
    const record = (id: string, error?: string) =>
      ({
        id,
        error,
        sessionId: 'session-test',
        workspaceId: 'workspace-test',
        sequence: 1,
        attachments: [],
        delivery: { kind: 'queue' },
        queue: { task: id },
        entry: { id, role: 'user', items: [] },
      }) as PendingSessionSend;
    let records = [record('uploading'), record('failed', 'offline')];
    const listeners = new Set<() => void>();
    store.set(runtimeAtom, {
      workspaceId: 'workspace-test',
      pendingSends: {
        getSnapshot: () => records,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    } as unknown as WorkspaceRuntime);
    await act(async () =>
      root?.render(
        createElement(
          Provider,
          { store },
          createElement(MessageQueueDisplay, {
            sessionId: 'session-test' as SessionId,
            items: [makeItem()],
            onRemove: () => undefined,
            onReorder: () => undefined,
            onEditStart: () => undefined,
            onSteer: () => undefined,
          })
        )
      )
    );
    const toggle = container!.querySelector<HTMLButtonElement>('[data-message-queue-toggle]')!;
    await act(async () => toggle.click());
    expect(toggle.textContent).toContain('3 queued');
    expect(container!.querySelector('[role="status"]')?.textContent).toBe('1 not sent1 preparing');

    await act(async () => {
      records = [...records, record('new-upload')];
      listeners.forEach((listener) => listener());
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('4 queued');
    expect(container!.querySelector('[role="status"]')?.textContent).toBe('1 not sent2 preparing');
    await act(async () => toggle.click());
    expect(container!.querySelectorAll('[data-pending-queue-row]').length).toBe(3);
    expect(container!.querySelector('[aria-label="Continue sending"]')).toBeTruthy();
  });

  it('shows why a queued send failed and gives visible feedback while it is retried', async () => {
    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'workspace-test' as WorkspaceId);
    const reason = "Lody on this computer couldn't prepare this attachment (request_timeout).";
    let records = [
      {
        id: 'held',
        error: reason,
        sessionId: 'session-test',
        workspaceId: 'workspace-test',
        sequence: 1,
        attachments: [],
        delivery: { kind: 'queue' },
        queue: { task: 'Remove these three metrics' },
        entry: { id: 'held', role: 'user', items: [] },
      } as unknown as PendingSessionSend,
    ];
    const listeners = new Set<() => void>();
    const publish = (error: string | undefined) => {
      records = records.map((send) => ({ ...send, error }));
      listeners.forEach((listener) => listener());
    };
    let attempts = 0;
    store.set(runtimeAtom, {
      workspaceId: 'workspace-test',
      pendingSends: {
        getSnapshot: () => records,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        // The cause persists: the retried attempt fails again at once.
        retry: () => {
          attempts += 1;
          publish(undefined);
          publish(reason);
        },
      },
    } as unknown as WorkspaceRuntime);
    vi.useFakeTimers();
    try {
      await act(async () =>
        root?.render(
          createElement(
            Provider,
            { store },
            createElement(MessageQueueDisplay, {
              sessionId: 'session-test' as SessionId,
              items: [],
              onRemove: () => undefined,
              onReorder: () => undefined,
              onEditStart: () => undefined,
              onSteer: () => undefined,
            })
          )
        )
      );
      const row = () => container!.querySelector<HTMLElement>('[data-pending-queue-row="held"]')!;
      const retryButton = () =>
        row().querySelector<HTMLButtonElement>('[aria-label="Continue sending"]');
      expect(row().querySelector('[role="alert"]')?.textContent).toBe(reason);

      await act(async () => retryButton()!.click());
      expect(attempts).toBe(1);
      // The click is acknowledged even though the attempt already failed again.
      expect(retryButton()).toBeNull();
      expect(row().querySelector('[role="alert"]')).toBeNull();
      expect(row().querySelector('[role="status"]')?.textContent).toBe('Sending');

      await act(async () => vi.advanceTimersByTime(600));
      expect(row().querySelector('[role="alert"]')?.textContent).toBe(reason);
      await act(async () => retryButton()!.click());
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the full-size image in the viewer without editing the row', async () => {
    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'workspace-test' as WorkspaceId);
    store.set(authTokenAtom, 'token');
    const item = {
      ...makeItem(),
      acpSessionConfig: {
        ...makeItem().acpSessionConfig,
        inputBlocks: [
          { type: 'text', text: ORIGINAL_TASK },
          {
            type: 'image',
            imageId: 'image-1',
            mimeType: 'image/png',
            sizeBytes: 1024,
            fileName: 'screenshot.png',
          },
        ],
      },
    } as unknown as MessageQueueItem;
    await act(async () => {
      root?.render(
        createElement(
          Provider,
          { store },
          createElement(MessageQueueDisplay, {
            sessionId: 'session-test' as SessionId,
            items: [item],
            onRemove: () => undefined,
            onReorder: () => undefined,
            onEditStart: (started: MessageQueueItem) => {
              editsStarted.push(started.$cid);
            },
            onSteer: () => undefined,
          })
        )
      );
    });

    const thumbnail = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Preview screenshot.png"]'
    );
    expect(thumbnail?.querySelector('img')?.getAttribute('src')).toBe('blob:thumbnail/image-1');
    await act(async () => thumbnail?.click());

    const images = [...document.querySelectorAll('img')].map((img) => img.getAttribute('src'));
    expect(images).toContain('blob:original/image-1');
    expect(editsStarted).toEqual([]);
    expect(container!.querySelector('textarea')).toBeNull();
  });

  it('keeps the scroll fade off the scroller and clamps a phone row to one line', async () => {
    const long =
      '暂时只写代码，不需要改任何的约定或者是 agent 的提示，后面还有很多不会发出去的说明。';
    await act(async () => {
      root?.render(
        createElement(MessageQueueDisplay, {
          sessionId: 'session-test' as SessionId,
          items: [{ ...makeItem(), $cid: 'cid-long', task: long }],
          onRemove: () => undefined,
          onReorder: () => undefined,
          onEditStart: () => undefined,
          onSteer: () => undefined,
          roomy: true,
          footerPosition: 'inline',
        })
      );
    });

    const scroller = container!.querySelector<HTMLElement>('[data-message-queue-scroll-region]');
    expect(scroller).toBeTruthy();
    expect(scroller!.style.maxHeight).toBe('min(25vh, 240px)');
    // Unset mask properties are '' in some jsdom builds and undefined in others.
    expect(scroller!.style.getPropertyValue('mask-image')).toBe('');
    expect(scroller!.style.getPropertyValue('-webkit-mask-image')).toBe('');
    expect(scroller!.parentElement?.style.overflow).toBe('hidden');
    expect(scroller!.parentElement?.style.maxHeight).toBe('min(25vh, 240px)');

    // The row wrapper has the same text. The clamp lives on the preview itself.
    const preview = [...container!.querySelectorAll('div')].find(
      (node) => node.textContent === long && node.style.whiteSpace === 'nowrap'
    );
    expect(preview).toBeTruthy();
    expect(preview?.style.display).not.toBe('-webkit-box');
  });

  it.each(['ios', 'android'] as const)(
    'uses touch More actions and drops drag handles in Capacitor %s landscape even when desktop layout is active',
    async (platform) => {
      const win = window as Window & {
        Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
      };
      const previousCapacitor = win.Capacitor;
      const reordered: Array<[string, string]> = [];
      win.Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => platform,
      };
      try {
        const first = { ...makeItem(), $cid: 'cid-1', task: 'First queued message' };
        const second = { ...makeItem(), $cid: 'cid-2', task: 'Second queued message' };
        await act(async () => {
          root?.render(
            createElement(MessageQueueDisplay, {
              sessionId: 'session-test' as SessionId,
              items: [first, second],
              scheduledItems: [
                {
                  scheduleId: 'sched-1',
                  content: 'Scheduled follow-up',
                  at: 30,
                  timeZone: 'UTC',
                  state: 'pending',
                },
              ],
              showSteerAction: true,
              roomy: false,
              footerPosition: 'below',
              onOpenScheduled: () => undefined,
              onEditScheduledTime: () => undefined,
              onCancelScheduled: () => undefined,
              onRemove: () => undefined,
              onReorder: (activeCid, overCid) => {
                reordered.push([activeCid, overCid]);
              },
              onEditStart: () => undefined,
              onSteer: () => undefined,
            })
          );
        });

        // Every queued and scheduled row folds into a More trigger and omits desktop drag/inline controls.
        const moreButtons = [
          ...container!.querySelectorAll<HTMLButtonElement>('[aria-label="More"]'),
        ];
        expect(moreButtons).toHaveLength(3);
        expect(container!.querySelector('[aria-label="Drag to reorder"]')).toBeNull();

        // Previews stay single-line ellipsis in touch rows.
        const preview = [...container!.querySelectorAll('div')].find(
          (node) => node.textContent === second.task && node.style.whiteSpace === 'nowrap'
        );
        expect(preview).toBeTruthy();

        // Opening the second row's More menu exposes Move to top so touch users can reorder without dragging.
        await act(async () => {
          moreButtons[1]!.click();
        });
        const moveToTop = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
          (item) => item.textContent?.includes('Move to top')
        );
        expect(moveToTop).toBeTruthy();
        await act(async () => {
          moveToTop!.click();
        });
        expect(reordered).toEqual([['cid-2', 'cid-1']]);
      } finally {
        if (previousCapacitor === undefined) {
          delete win.Capacitor;
        } else {
          win.Capacitor = previousCapacitor;
        }
      }
    }
  );

  it('uses touch More actions on coarse-pointer wide viewports without relying on roomy', async () => {
    const previousMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      const first = { ...makeItem(), $cid: 'cid-1', task: 'First item' };
      const second = { ...makeItem(), $cid: 'cid-2', task: 'Second item' };
      await act(async () => {
        root?.render(
          createElement(MessageQueueDisplay, {
            sessionId: 'session-test' as SessionId,
            items: [first, second],
            showSteerAction: true,
            roomy: false,
            onRemove: () => undefined,
            onReorder: () => undefined,
            onEditStart: () => undefined,
            onSteer: () => undefined,
          })
        );
      });

      expect(container!.querySelectorAll('[aria-label="More"]')).toHaveLength(2);
      expect(container!.querySelector('[aria-label="Drag to reorder"]')).toBeNull();
    } finally {
      window.matchMedia = previousMatchMedia;
    }
  });
});

describe('composer edit of a queued message', () => {
  type Harness = ReturnType<typeof useQueuedMessageComposerEdit>;
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let current: Harness | undefined;
  let writes: Array<{ cid: string; next: MessageQueueItem }>;
  let saves: Array<{ cid: string; patch: Record<string, unknown> }>;
  let finished: string[];
  let begun: Array<{ text: string; extra?: unknown }>;
  let now: number;

  const composer = {
    beginQueueEdit: (text: string, _mentions?: unknown, extra?: unknown) => {
      begun.push({ text, extra });
    },
    finishQueueEdit: (mode: 'restore' | 'keep') => {
      finished.push(mode);
    },
  };

  function Probe(props: { items: MessageQueueItem[]; visible: boolean }) {
    current = useQueuedMessageComposerEdit({
      sessionId: 'session-edit' as SessionId,
      items: props.items,
      ready: true,
      visible: props.visible,
      composerRef: { current: composer },
      updateMessageQueueItem: async (cid, updater) => {
        const item = props.items.find((row) => row.$cid === cid);
        if (item) writes.push({ cid, next: updater(item) });
      },
      saveMessageQueueEdit: async (cid, patch) => {
        saves.push({ cid, patch: patch as Record<string, unknown> });
      },
      editor: { userId: 'editor', userName: 'Editor' },
      finishDraftWithoutComposer: () => {},
    });
    return null;
  }

  const render = async (items: MessageQueueItem[], visible = true) => {
    await act(async () => {
      root?.render(createElement(Provider, { store }, createElement(Probe, { items, visible })));
    });
  };
  let store: ReturnType<typeof createStore>;

  beforeEach(async () => {
    await initI18n('en');
    store = createStore();
    writes = [];
    saves = [];
    finished = [];
    begun = [];
    now = Date.parse('2026-11-27T10:00:00Z');
    vi.useFakeTimers({ now, toFake: ['setInterval', 'clearInterval', 'Date'] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    vi.useRealTimers();
  });

  const locked = (item: MessageQueueItem) =>
    ({ ...item, isEditing: true, editingStartedAt: Date.now() }) as MessageQueueItem;

  it('writes only the lock on start, and renews it only while the editor is visible', async () => {
    const item = makeItem();
    await render([item]);
    await act(async () => current!.start(item));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.next).toMatchObject({ isEditing: true, task: ORIGINAL_TASK });
    expect(writes[0]!.next.acpSessionConfig).toEqual(item.acpSessionConfig);
    await render([locked(item)]);
    writes = [];

    await act(async () => vi.advanceTimersByTime(QUEUED_EDIT_RENEW_INTERVAL_MS));
    expect(writes.map((write) => write.next.isEditing)).toEqual([true]);

    // Hidden (left the Session, minimized): renewal stops and the lease lapses.
    await render([locked(item)], false);
    writes = [];
    await act(async () => vi.advanceTimersByTime(QUEUED_EDIT_RENEW_INTERVAL_MS * 6));
    expect(writes).toEqual([]);
  });

  it('treats an untouched save as a cancel and keeps the author', async () => {
    const externalAuthor = { v: 1, kind: 'external', source: 'ryugi', label: 'Ryugi' } as const;
    const item = { ...makeItem(), author: externalAuthor } as unknown as MessageQueueItem;
    await render([item]);
    await act(async () => current!.start(item));
    await render([locked(item)]);
    let accepted = false;
    await act(async () => {
      accepted = await current!.save({
        composerBlocks: [
          {
            type: 'text',
            text: ORIGINAL_TASK,
            spans: [{ start: 0, end: 8, kind: 'file', label: '@Refactor', target: 'Refactor' }],
          },
        ],
        attachments: [],
        runConfig: queuedRunConfigOf(item),
        buildConfig: () => {
          throw new Error('unchanged edits keep the frozen config');
        },
      });
    });
    expect(accepted).toBe(true);
    expect(saves).toEqual([]);
    expect(writes.at(-1)!.next).toMatchObject({
      isEditing: false,
      userId: 'user-1',
      author: externalAuthor,
    });
    expect(current!.edit).toBeUndefined();
  });

  it('saves a real change under the editor and keeps the frozen Role revision', async () => {
    const item = {
      ...makeItem(),
      author: { v: 1, kind: 'external', source: 'ryugi', label: 'Ryugi' },
      acpSessionConfig: {
        ...makeItem().acpSessionConfig!,
        agentRoleId: 'role-reviewer',
        agentRoleRevision: 3,
      },
    } as unknown as MessageQueueItem;
    await render([item]);
    await act(async () => current!.start(item));
    await render([locked(item)]);
    await act(async () => {
      await current!.save({
        composerBlocks: [{ type: 'text', text: 'Refactor the queue, keep the order' }],
        attachments: [],
        runConfig: queuedRunConfigOf(item),
        buildConfig: () => {
          throw new Error('an unchanged run config keeps its frozen fields');
        },
      });
    });
    expect(saves).toHaveLength(1);
    expect('author' in saves[0]!.patch).toBe(true);
    expect(saves[0]!.patch.author).toBeUndefined();
    expect(saves[0]!.patch).toMatchObject({
      task: 'Refactor the queue, keep the order',
      userId: 'editor',
      userName: 'Editor',
      isEditing: false,
      acpSessionConfig: {
        prompt: 'Refactor the queue, keep the order',
        agentRoleId: 'role-reviewer',
        agentRoleRevision: 3,
      },
    });
  });

  it('rebuilds the config when the edit picks another model', async () => {
    const item = makeItem();
    await render([item]);
    await act(async () => current!.start(item));
    await render([locked(item)]);
    await act(async () => {
      await current!.save({
        composerBlocks: [{ type: 'text', text: ORIGINAL_TASK }],
        attachments: [],
        runConfig: { ...queuedRunConfigOf(item), modelId: 'opus' },
        buildConfig: (inputBlocks) => ({
          prompt: ORIGINAL_TASK,
          inputBlocks,
          cliType: 'claude-code',
          agentType: 'claude-code',
          modelId: 'opus',
        }),
      });
    });
    expect(saves[0]!.patch).toMatchObject({
      userId: 'editor',
      acpSessionConfig: { modelId: 'opus' },
    });
  });

  it('deletes by identity after reorder and restores the draft even if the snapshot arrives first', async () => {
    const item = makeItem();
    const other = { ...item, $cid: 'cid-1', task: 'Keep this' };
    await render([item, other]);
    await act(async () => current!.start(item));
    let rows = [other, locked(item)];
    await render(rows);
    writes = [];
    let resolve!: (success: boolean) => void;
    const result = new Promise<boolean>((done) => {
      resolve = done;
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = current!.remove((cid) => {
        rows = rows.filter((row) => row.$cid !== cid);
        return result;
      });
    });
    await render(rows);
    expect(rows).toEqual([other]);
    expect(finished).toEqual([]);
    await act(async () => {
      resolve(true);
      await pending;
    });
    expect(finished).toEqual(['restore']);
    expect(current!.edit).toBeUndefined();
    expect(writes).toEqual([]);
    expect(saves).toEqual([]);
  });

  it('keeps the locked edit on deletion failure', async () => {
    const item = makeItem();
    await render([item]);
    await act(async () => current!.start(item));
    await render([locked(item)]);
    writes = [];
    await act(async () => current!.remove(async () => false));
    expect(current!.edit?.cid).toBe(item.$cid);
    expect(finished).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('keeps the edit as a draft when its row ran or was removed meanwhile', async () => {
    const item = makeItem();
    await render([item]);
    await act(async () => current!.start(item));
    await render([locked(item)]);
    await render([]);
    expect(finished).toEqual(['keep']);
    expect(current!.edit).toBeUndefined();
  });

  it('separates an unconfirmed draft from a failed queue send and lets either return to the composer', async () => {
    const store = createStore();
    const failedSend = {
      id: 'failed-queued-turn',
      sessionId: 'session-test' as SessionId,
      workspaceId: 'workspace-test' as WorkspaceId,
      sequence: 1,
      error: 'Image upload failed',
      delivery: { kind: 'queue' as const },
      queue: { task: 'Check this image' },
      attachments: [
        {
          id: 'img-1',
          kind: 'image' as const,
          source: new Blob(['img']),
          name: 'shot.png',
          mimeType: 'image/png',
          lastModified: 0,
          error: 'Image upload failed',
          progress: 0,
        },
      ],
      entry: {
        id: 'failed-queued-turn',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-10-01T00:00:00.000Z',
        status: 'pending',
        read: false,
        finished: true,
        items: [{ type: 'text', text: 'Check this image' }],
        fileDiff: [],
      },
    };
    const snapshot = [
      failedSend,
      {
        ...failedSend,
        id: 'retained',
        persisted: true,
        inputState: 'unknown',
        queueReplace: { cid: 'removed' },
        error: undefined,
        attachments: [],
      },
    ];
    const pendingSends = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      retry: () => {},
      cancel: async () => {},
    };
    store.set(runtimeAtom, {
      workspaceId: 'workspace-test',
      pendingSends,
    } as never);
    const edited: string[] = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const hostRoot = createRoot(host);
    try {
      await act(async () => {
        hostRoot.render(
          createElement(
            Provider,
            { store },
            createElement(MessageQueueDisplay, {
              sessionId: 'session-test' as SessionId,
              items: [],
              onRemove: () => undefined,
              onReorder: () => undefined,
              onEditStart: () => undefined,
              onEditPendingSend: (record) => {
                edited.push(record.id);
              },
              onSteer: () => undefined,
            })
          )
        );
      });
      const row = host.querySelector<HTMLElement>('[data-pending-queue-row="failed-queued-turn"]')!;
      const editButton = row.querySelector<HTMLButtonElement>('[aria-label="Edit"]');
      expect(editButton).not.toBeNull();
      await act(async () => {
        editButton!.click();
      });
      const draft = host.querySelector<HTMLElement>('[data-pending-queue-row="retained"]')!;
      expect(draft.querySelector('[role="alert"]')?.textContent).toContain('has not confirmed');
      expect(draft.querySelectorAll('button')).toHaveLength(2);
      expect(draft.querySelector('[aria-label="Discard this edit"]')).not.toBeNull();
      await act(async () => {
        draft.querySelector<HTMLButtonElement>('[aria-label="Edit"]')!.click();
      });
      expect(edited).toEqual(['failed-queued-turn', 'retained']);
      const toggle = host.querySelector<HTMLButtonElement>('[data-message-queue-toggle]')!;
      await act(async () => toggle.click());
      expect(toggle.textContent).toContain('1 paused');
      expect(toggle.querySelector('[role="status"]')?.textContent).toBe('1 not sent');
    } finally {
      await act(async () => hostRoot.unmount());
      host.remove();
    }
  });

  it('resumes a failed held queue edit with its kept blocks and failed draft attachments', async () => {
    const item = {
      ...makeItem(),
      acpSessionConfig: {
        ...makeItem().acpSessionConfig!,
        inputBlocks: [
          {
            type: 'image',
            imageId: 'kept-img-1',
            mimeType: 'image/png',
            sizeBytes: 120,
            fileName: 'kept.png',
          },
          { type: 'text', text: ORIGINAL_TASK },
        ],
      },
    } as unknown as MessageQueueItem;
    const failedPendingEdit = {
      id: 'failed-edit-turn',
      sessionId: 'session-test' as SessionId,
      workspaceId: 'workspace-test' as WorkspaceId,
      sequence: 1,
      error: 'Upload failed',
      delivery: { kind: 'queue' as const },
      queue: { task: 'Updated text with new image' },
      queueReplace: { cid: item.$cid },
      attachments: [
        {
          id: 'added-img-1',
          kind: 'image' as const,
          source: new Blob(['new-img']),
          name: 'added.png',
          mimeType: 'image/png',
          lastModified: 0,
          error: 'Upload failed',
          progress: 0,
        },
      ],
      entry: {
        id: 'failed-edit-turn',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-10-01T00:00:00.000Z',
        status: 'pending',
        read: false,
        finished: true,
        items: [{ type: 'text', text: 'Updated text with new image' }],
        inputConfig: {
          prompt: 'Updated text with new image',
          inputBlocks: [
            {
              type: 'image',
              imageId: 'kept-img-1',
              mimeType: 'image/png',
              sizeBytes: 120,
              fileName: 'kept.png',
            },
            { type: 'text', text: 'Updated text with new image' },
          ],
        },
        fileDiff: [],
      },
    };
    await render([locked(item)]);
    await act(async () => {
      await current!.resumeFailedSave(item, failedPendingEdit as never);
    });
    expect(current!.edit).toMatchObject({
      cid: item.$cid,
      text: 'Updated text with new image',
      keptBlocks: [
        {
          type: 'image',
          imageId: 'kept-img-1',
          fileName: 'kept.png',
        },
      ],
    });
    expect(begun).toHaveLength(1);
    expect(begun[0]!.text).toBe('Updated text with new image');
    expect(begun[0]!.extra).toMatchObject({
      images: [
        expect.objectContaining({
          localId: 'added-img-1',
          source: 'restored',
          status: 'failed',
          error: 'Upload failed',
        }),
      ],
    });
  });

  it('marks paused queue drafts visually and renders Sending state for rows in pendingSendCids', async () => {
    const pausedItem = { ...makeItem(), $cid: 'cid-paused', paused: true };
    const secondItem = { ...makeItem(), $cid: 'cid-second', userTurnId: 'turn-1', task: 'Second' };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await initI18n('en');
      // All-paused queue switches header to Paused drafts and tags each paused row.
      await act(async () => {
        root.render(
          createElement(MessageQueueDisplay, {
            sessionId: 'session-test' as SessionId,
            items: [pausedItem],
            showSteerAction: true,
            sendWhileIdle: true,
            onRemove: () => undefined,
            onReorder: () => undefined,
            onEditStart: () => undefined,
            onSteer: () => undefined,
          })
        );
      });
      expect(container.textContent).toContain('Paused drafts');
      expect(container.textContent).toContain('1 paused');
      expect(container.querySelector('[data-queue-paused-tag]')?.textContent).toBe('Paused');

      // Mixed queue keeps Up next header, tags paused row, and shows Sending for pendingSendCids.
      await act(async () => {
        root.render(
          createElement(MessageQueueDisplay, {
            sessionId: 'session-test' as SessionId,
            items: [pausedItem, secondItem],
            showSteerAction: true,
            nativeSteerAvailable: true,
            sendWhileIdle: false,
            pendingSendCids: new Set(['cid-second']),
            onRemove: () => undefined,
            onReorder: () => undefined,
            onEditStart: () => undefined,
            onSteer: () => undefined,
          })
        );
      });
      expect(container.textContent).toContain('Up next');
      expect(container.querySelectorAll('[data-queue-paused-tag]')).toHaveLength(1);
      const sendingButton = container.querySelector<HTMLButtonElement>(
        '[data-message-queue-sending]'
      );
      expect(sendingButton).not.toBeNull();
      expect(sendingButton?.disabled).toBe(true);
      expect(sendingButton?.textContent).toContain('Sending…');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('acquires, renews, passes canonicalLease on save, and cancels via canonical queue/edit', async () => {
    await initI18n('en');
    const hexVersion1 = 'a'.repeat(64);
    const hexVersion2 = 'b'.repeat(64);
    const editCalls: Array<Record<string, unknown>> = [];
    const editQueuedItem = vi.fn(async (params: Record<string, unknown>) => {
      editCalls.push(params);
      if (params.action === 'start') {
        return {
          queueItemId: String(params.queueItemId),
          inputId: String(params.inputId),
          editing: true,
          paused: false,
          editToken: 'tok-lease-1',
          version: hexVersion1,
          editingStartedAt: Date.now(),
        };
      }
      if (params.action === 'renew') {
        return {
          queueItemId: String(params.queueItemId),
          inputId: String(params.inputId),
          editing: true,
          paused: false,
          editToken: 'tok-lease-1',
          version: hexVersion2,
          editingStartedAt: Date.now(),
        };
      }
      return {
        queueItemId: String(params.queueItemId),
        inputId: String(params.inputId),
        editing: false,
        paused: false,
      };
    });

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit: vi.fn(async () => 'accepted' as const),
        lookupReceipt: vi.fn(async () => 'unknown' as const),
        stopTurn: vi.fn(async () => 'applied' as const),
        stageAttachments: vi.fn(async () => {}),
        cancelAttachmentStaging: vi.fn(async () => false),
        editQueuedItem: editQueuedItem as never,
      }),
    });

    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'ws-canon' as WorkspaceId);
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId('session-canon' as SessionId)]: {
        id: 'session-canon' as SessionId,
        historyBackend: 'roost',
      } as SessionMeta,
    });
    const saves: Array<{ cid: string; options?: unknown }> = [];
    const legacyUpdates: string[] = [];
    let shouldFailSave = true;
    let current!: ReturnType<typeof useQueuedMessageComposerEdit>;

    const item = { ...makeItem(), userTurnId: 'in-queue-1' } as MessageQueueItem;
    const composer = { beginQueueEdit: () => {}, finishQueueEdit: () => {} };

    function Probe() {
      current = useQueuedMessageComposerEdit({
        sessionId: 'session-canon' as SessionId,
        items: [item],
        ready: true,
        visible: true,
        composerRef: { current: composer },
        updateMessageQueueItem: async (cid) => {
          legacyUpdates.push(cid);
        },
        saveMessageQueueEdit: async (cid, _patch, options) => {
          saves.push({ cid, options });
          if (shouldFailSave) throw new Error('conflict');
        },
        editor: { userId: 'editor', userName: 'Editor' },
        finishDraftWithoutComposer: () => {},
      });
      return null;
    }

    vi.useFakeTimers({
      now: Date.parse('2026-12-31T10:00:00Z'),
      toFake: ['setInterval', 'clearInterval', 'Date'],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Provider, { store }, createElement(Probe)));
      });
      await act(async () => {
        await current.start(item);
      });
      expect(editCalls[0]).toMatchObject({
        sessionId: 'session-canon',
        queueItemId: item.$cid,
        inputId: 'in-queue-1',
        action: 'start',
      });
      expect(legacyUpdates).toEqual([]);

      // Renew updates the active version in the lease.
      await act(async () => {
        vi.advanceTimersByTime(QUEUED_EDIT_RENEW_INTERVAL_MS);
      });
      expect(editCalls[1]).toMatchObject({
        action: 'renew',
        editToken: 'tok-lease-1',
      });

      // Failed save keeps the lease intact so the user can retry.
      let ok = true;
      await act(async () => {
        ok = await current.save({
          composerBlocks: [{ type: 'text', text: 'Updated prompt' }],
          attachments: [],
          runConfig: queuedRunConfigOf(item),
          buildConfig: () => item.acpSessionConfig!,
        });
      });
      expect(ok).toBe(false);
      expect(saves[0]?.options).toMatchObject({
        canonicalLease: { editToken: 'tok-lease-1', version: hexVersion2 },
      });

      // Retried save succeeds and clears the lease without sending cancel.
      shouldFailSave = false;
      await act(async () => {
        ok = await current.save({
          composerBlocks: [{ type: 'text', text: 'Updated prompt' }],
          attachments: [],
          runConfig: queuedRunConfigOf(item),
          buildConfig: () => item.acpSessionConfig!,
        });
      });
      expect(ok).toBe(true);
      expect(editCalls.some((c) => c.action === 'cancel')).toBe(false);

      // Starting again and canceling sends canonical action: 'cancel'.
      await act(async () => {
        await current.start(item);
      });
      await act(async () => {
        current.cancel();
      });
      expect(editCalls.at(-1)).toMatchObject({
        sessionId: 'session-canon',
        queueItemId: item.$cid,
        inputId: 'in-queue-1',
        action: 'cancel',
        editToken: 'tok-lease-1',
      });
      expect(legacyUpdates).toEqual([]);

      // Switching session metadata to legacy 'loro' bypasses Roost-only canonical queue/edit.
      const callsBeforeLoro = editCalls.length;
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId('session-canon' as SessionId)]: {
          id: 'session-canon' as SessionId,
          historyBackend: 'loro',
        } as SessionMeta,
      });
      await act(async () => {
        await current.start(item);
      });
      expect(editCalls.length).toBe(callsBeforeLoro);
      expect(legacyUpdates).toEqual([item.$cid]);
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
      await act(async () => root.unmount());
      container.remove();
      vi.useRealTimers();
    }
  });
});
