// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getSessionRoomId, type SessionId, type SessionMeta, type WorkspaceId } from '@lody/shared';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sessionMetaCacheAtom } from '../src/atoms/session-meta-cache';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';
import { MarkdownRenderer } from '../src/components/ai-gui/markdown-renderer';
import {
  BotInboxLinkProvider,
  SessionLinkProvider,
} from '../src/components/ai-gui/session-link-context';
import { BotConversationLinks } from '../src/components/bot/bot-conversation-links';
import { SESSION_DEEP_LINK_EVENT } from '../src/lib/session-deep-link';
import { toastManager } from '../src/lib/toast';
import { createTestI18n, withTestI18n } from './test-i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const testI18n = createTestI18n();
let root: Root;
let container: HTMLDivElement;
let opened: string[];
let left: string[];
let messages: unknown[];
let unsubscribe: () => void;
const onLeave = (event: Event) => left.push((event as CustomEvent<string>).detail);

beforeEach(() => {
  opened = [];
  left = [];
  messages = [];
  vi.spyOn(toastManager, 'add').mockImplementation((options) => {
    messages.push(options.title);
    return 'toast';
  });
  window.addEventListener(SESSION_DEEP_LINK_EVENT, onLeave);
  unsubscribe = () => window.removeEventListener(SESSION_DEEP_LINK_EVENT, onLeave);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  unsubscribe();
  vi.restoreAllMocks();
});

async function clickLink(href: string, insideConversation = false) {
  const store = createStore();
  store.set(currentWorkspaceIdAtom, 'ws_1' as WorkspaceId);
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId('child' as SessionId)]: { id: 'child' } as SessionMeta,
  });
  const text = <MarkdownRenderer text={`See [Child](${href}).`} />;
  await act(async () =>
    root.render(
      withTestI18n(
        <Provider store={store}>
          <BotConversationLinks conversationId="own" onOpen={(id) => opened.push(id)}>
            {insideConversation ? <SessionLinkProvider enabled>{text}</SessionLinkProvider> : text}
          </BotConversationLinks>
        </Provider>,
        testI18n
      )
    )
  );
  const chip = container.querySelector<HTMLButtonElement>('button[data-session-link]');
  expect(chip).not.toBeNull();
  await act(async () => chip!.click());
}

it.each([
  ['a thread', false],
  ['a conversation in the side panel', true],
])('opens a conversation linked from %s beside the Bot', async (_place, insideConversation) => {
  await clickLink('lody://session/child?workspace=ws_1', insideConversation);
  expect({ opened, left, messages }).toEqual({ opened: ['child'], left: [], messages: [] });
});

it('says so when the linked conversation is not available here', async () => {
  await clickLink('lody://session/gone?workspace=ws_1');
  expect(opened).toEqual([]);
  expect(messages).toEqual(['Unable to open this conversation.']);
});

it('leaves the Bot for a conversation in another workspace', async () => {
  await clickLink('lody://session/child?workspace=ws_2');
  expect(opened).toEqual([]);
  expect(left).toEqual(['lody://session/child?workspace=ws_2']);
});

it('renders inline inbox: links as clickable chips and marks handled items', async () => {
  const store = createStore();
  store.set(currentWorkspaceIdAtom, 'ws_1' as WorkspaceId);
  const openedInbox: string[] = [];

  await act(async () =>
    root.render(
      withTestI18n(
        <Provider store={store}>
          <BotInboxLinkProvider
            bridge={{
              openInboxCard: (cardId) => openedInbox.push(cardId),
              isHandled: (cardId) => cardId === 'card-done',
            }}
          >
            <MarkdownRenderer text="Please [approve rollout](inbox:card-open) after [shipped check](inbox:card-done)." />
          </BotInboxLinkProvider>
        </Provider>,
        testI18n
      )
    )
  );

  const openChip = container.querySelector<HTMLButtonElement>(
    'button[data-inbox-link="card-open"]'
  );
  const doneChip = container.querySelector<HTMLButtonElement>(
    'button[data-inbox-link="card-done"]'
  );
  expect(openChip).not.toBeNull();
  expect(doneChip).not.toBeNull();
  expect(openChip?.getAttribute('data-inbox-handled')).toBe('false');
  expect(doneChip?.getAttribute('data-inbox-handled')).toBe('true');

  await act(async () => openChip!.click());
  await act(async () => doneChip!.click());
  expect(openedInbox).toEqual(['card-open', 'card-done']);
});
