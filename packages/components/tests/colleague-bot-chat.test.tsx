// @vitest-environment jsdom
import type { BotCollabRequestDoc, BotId, SessionId } from '@lody/shared';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ColleagueConversationView } from '@/components/bot/colleague-bot-chat';
import { buildColleagueTimeline } from '@/components/bot/colleague-chat-model';
import { createTestI18n, withTestI18n } from './test-i18n';

const ME = 'user-me';
const ALICE = 'user-alice';

function request(id: string, createdAt: number, extra: object = {}): BotCollabRequestDoc {
  return {
    v: 1,
    id,
    toBotId: 'bot-alice' as BotId,
    toOwnerUserId: ALICE,
    toBotName: 'Atlas',
    fromUserId: ME,
    fromSessionId: 'session-me' as SessionId,
    prompt: `question ${id}`,
    status: 'pending',
    createdAt,
    updatedAt: createdAt,
    ...extra,
  } as BotCollabRequestDoc;
}
const incoming = (id: string, createdAt: number, extra: object = {}) =>
  request(id, createdAt, {
    toBotId: 'bot-me',
    toOwnerUserId: ME,
    fromUserId: ALICE,
    fromUserName: 'Alice',
    ...extra,
  });
const completed = (at: number, replyText?: string) => ({
  status: 'completed',
  completedAt: at,
  updatedAt: at,
  ...(replyText ? { replyText } : {}),
});

describe('colleague conversation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(
    requests: BotCollabRequestDoc[],
    extra: Partial<ComponentProps<typeof ColleagueConversationView>> = {}
  ) {
    const actions = {
      cancellingId: null,
      onCancel: vi.fn(),
      onResend: vi.fn(),
      onRetryOutbox: vi.fn(),
      onRemoveOutbox: vi.fn(),
    };
    await act(async () =>
      root.render(
        withTestI18n(
          <ColleagueConversationView
            entries={buildColleagueTimeline(requests, ME)}
            outbox={[]}
            colleagueName="Alice"
            renderIncoming={(item) => <button type="button">decide {item.id}</button>}
            actions={actions}
            {...extra}
          />,
          createTestI18n()
        )
      )
    );
    return actions;
  }
  const entry = (kind: string, id: string) =>
    container.querySelector(`[data-colleague-entry="${kind}"][data-request-id="${id}"]`);
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((item) => item.textContent === label);

  it('places a late reply where it arrived and names the message it answers', () => {
    const timeline = buildColleagueTimeline(
      [request('a', 1, completed(9, 'answer a')), request('b', 2), incoming('c', 5)],
      ME
    );
    expect(timeline.map((item) => [item.key, item.own])).toEqual([
      ['a:message', true],
      ['b:message', true],
      ['c:message', false],
      ['a:reply', false],
    ]);
    expect(timeline.at(-1)?.answers).toBe('question a');
    expect(
      buildColleagueTimeline([request('a', 1, completed(2, 'now'))], ME)[1]?.answers
    ).toBeUndefined();
  });

  it('waits without a working state until the colleague allows the message', async () => {
    const actions = await render([request('a', 1)]);
    expect(entry('working', 'a')).toBeNull();
    expect(entry('message', 'a')?.textContent).toContain('Waiting for Alice');
    await act(async () => button('Withdraw')?.click());
    expect(actions.onCancel).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
  });

  it('never tells the sender that a private draft exists', async () => {
    await render([
      request('a', 1, {
        status: 'draft_ready',
        reviewBeforeSend: true,
        executionSessionId: 'exec',
        decidedAt: 2,
      }),
    ]);
    expect(entry('working', 'a')).not.toBeNull();
    expect(container.innerHTML).not.toMatch(/draft/i);
  });

  it('credits a hand-written answer to the person and a generated one to the assistant', async () => {
    await render([
      request('n', 1, { kind: 'notify', ...completed(2, 'thanks') }),
      request('r', 3, { reviewBeforeSend: true, ...completed(4, 'the plan') }),
      request('own', 5, { ...completed(6, 'my own words'), repliedByOwner: true }),
    ]);
    expect(entry('reply', 'own')?.textContent).toContain('Alice');
    expect(entry('reply', 'own')?.textContent).not.toContain('assistant');
    const person = entry('reply', 'n')?.textContent ?? '';
    const assistant = entry('reply', 'r')?.textContent ?? '';
    expect(person).toContain('Alice');
    expect(person).not.toContain('assistant');
    expect(assistant).toContain("Alice's assistant");
    expect(assistant).toContain('confirmed by Alice');
  });

  it('offers a decision only on messages the reader still has to handle', async () => {
    await render([
      incoming('open', 1),
      incoming('gone', 2, { status: 'cancelled' }),
      incoming('done', 3, completed(4, 'sent')),
    ]);
    expect(button('decide open')).toBeDefined();
    expect(button('decide gone')).toBeUndefined();
    expect(button('decide done')).toBeUndefined();
    expect(entry('message', 'gone')?.textContent).toContain('Alice withdrew this');
  });

  it('explains a refusal and lets the sender repeat a failed message', async () => {
    const actions = await render([
      request('no', 1, { status: 'rejected', rejectionReason: 'busy', completedAt: 2 }),
      request('bad', 3, {
        status: 'failed',
        error: 'raw diagnostic',
        errorCode: 'empty_reply',
        completedAt: 4,
      }),
    ]);
    expect(entry('outcome', 'no')?.textContent).toContain('Alice declined: busy');
    expect(entry('outcome', 'bad')?.textContent).toContain('finished without a reply');
    expect(entry('outcome', 'bad')?.textContent).not.toContain('raw diagnostic');
    await act(async () => button('Send again')?.click());
    expect(actions.onResend).toHaveBeenCalledWith(expect.objectContaining({ id: 'bad' }));
  });

  it('keeps an unsent message visible with its reason', async () => {
    const item = {
      id: 'out',
      kind: 'request' as const,
      text: 'big file',
      attachments: [],
      state: 'failed' as const,
      error: 'upload stopped',
    };
    const actions = await render([], { outbox: [item] });
    expect(container.textContent).toContain('big file');
    expect(container.textContent).toContain('Not sent: upload stopped');
    await act(async () => button('Retry')?.click());
    expect(actions.onRetryOutbox).toHaveBeenCalledWith(item);
  });
});
