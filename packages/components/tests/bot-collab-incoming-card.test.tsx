// @vitest-environment jsdom
import type { BotCollabRequestAction, BotCollabRequestDoc, WorkspaceBot } from '@lody/shared';
import { createStore, Provider, type PrimitiveAtom } from 'jotai';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { BotCollabIncomingRequestCard } from '@/components/bot/bot-collab-approval-banner';
import { createTestI18n, withTestI18n } from './test-i18n';

vi.mock('@/atoms/runtime', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  activeWorkspaceRuntimeAtom: (await import('jotai')).atom(null as unknown),
}));

const request = {
  v: 1,
  id: 'req-1',
  toBotId: 'bot-me',
  toOwnerUserId: 'user-me',
  toBotName: 'Atlas',
  fromUserId: 'user-alice',
  fromUserName: 'Alice',
  fromSessionId: 'session-alice',
  prompt: 'Which day are we shipping?',
  status: 'pending',
  createdAt: 1,
  updatedAt: 1,
} as BotCollabRequestDoc;
const bot = { id: 'bot-me', machineId: 'machine-me', activeSessionId: 'home' } as WorkspaceBot;

describe('incoming request card', () => {
  let container: HTMLDivElement;
  let root: Root;
  let sent: BotCollabRequestAction[];

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    sent = [];
    const store = createStore();
    store.set(activeWorkspaceRuntimeAtom as unknown as PrimitiveAtom<unknown>, {
      requestMachineBotRequests: async (
        _machineId: string,
        input: { action: BotCollabRequestAction }
      ) => {
        sent.push(input.action);
        return { ok: false, requestId: 'req-1', error: 'refused' };
      },
    });
    await act(async () =>
      root.render(
        <Provider store={store}>
          {withTestI18n(
            <BotCollabIncomingRequestCard bot={bot} request={request} requesterName="Alice" />,
            createTestI18n()
          )}
        </Provider>
      )
    );
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((item) => item.textContent === label)!;
  const click = (label: string) => act(async () => button(label).click());
  const textarea = () => container.querySelector('textarea')!;
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea(),
        value
      );
      textarea().dispatchEvent(new Event('input', { bubbles: true }));
    });

  it('makes reviewing first the main choice once a note is written, and keeps the note after a refusal', async () => {
    const mainStyle = button('Allow').className;
    expect(button('Draft first').className).not.toBe(mainStyle);
    await type('  Thursday, but skip the reason  ');
    expect(button('Draft first').className).toBe(mainStyle);
    expect(button('Allow').className).not.toBe(mainStyle);

    await click('Draft first');
    expect(sent).toEqual([
      expect.objectContaining({
        kind: 'approve',
        reviewBeforeSend: true,
        ownerNote: 'Thursday, but skip the reason',
      }),
    ]);
    expect(textarea().value).toContain('Thursday, but skip the reason');
  });

  it('sends a personal answer, and keeps it when it is refused', async () => {
    await click('Reply myself');
    expect(button('Send').disabled).toBe(true);
    await type('Thursday.');
    await click('Send');
    expect(sent).toEqual([expect.objectContaining({ kind: 'reply', replyText: 'Thursday.' })]);
    expect(textarea().value).toBe('Thursday.');
  });

  it('refuses a note that is too long instead of cutting it', async () => {
    await type('x'.repeat(2_003));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('3');
    expect(button('Allow').disabled).toBe(true);
    expect(button('Draft first').disabled).toBe(true);
    expect(textarea().value).toHaveLength(2_003);
  });
});
