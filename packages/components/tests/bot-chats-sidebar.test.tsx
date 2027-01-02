// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createBotChatDoc,
  type BotChatDoc,
  type BotId,
  type SessionId,
  type WorkspaceBot,
} from '@lody/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BotChatsSidebar } from '../src/components/bot/bot-chats-panel';
import { createTestI18n, withTestI18n } from './test-i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const botId = 'bot:primary:ws-ui:alice' as BotId;
const bot: WorkspaceBot = {
  v: 1,
  id: botId,
  kind: 'primary',
  ownerUserId: 'alice',
  visibility: 'private',
  name: 'Alice Bot',
  activeSessionId: 'sess-main' as SessionId,
  machineId: 'm-1' as never,
  createdAt: 100,
  updatedAt: 100,
  revision: 1,
};
const chat: BotChatDoc = createBotChatDoc({
  chatId: 'chat-1',
  botId,
  sessionId: 'sess-chat' as SessionId,
  title: 'Release room',
  memberUserIds: ['bob'],
  createdBy: 'alice',
  now: 100,
});

const i18n = createTestI18n();
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function renderSidebar() {
  await act(async () =>
    root.render(
      withTestI18n(
        <BotChatsSidebar
          layout="bubbles"
          chats={[chat]}
          botsById={new Map([[botId, bot]])}
          botAvatarsById={new Map()}
          currentUserId="alice"
          selectedChatId={chat.chatId}
          pinnedChatIds={new Set()}
          unreadChatIds={new Set()}
          attentionChatIds={new Set()}
          resolveMember={(userId) => ({ userId, name: userId })}
          onToggleLayout={vi.fn()}
          onSelectChat={vi.fn()}
          onTogglePin={vi.fn()}
          onMarkRead={vi.fn()}
          onCopyLink={vi.fn()}
          onOpenCreate={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenBotSettings={vi.fn()}
          onRequestLeaveOrDelete={vi.fn()}
        />,
        i18n
      )
    )
  );
}

it('dismisses header and row menus on outside pointerdown and Escape', async () => {
  await renderSidebar();

  const headerMenu = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="More options"]')!;
  await act(async () => headerMenu().click());
  expect(container.querySelector('[role="menuitemcheckbox"]')).not.toBeNull();
  await act(async () => {
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  });
  expect(container.querySelector('[role="menuitemcheckbox"]')).toBeNull();

  await act(async () => headerMenu().click());
  expect(container.querySelector('[role="menuitemcheckbox"]')).not.toBeNull();
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(container.querySelector('[role="menuitemcheckbox"]')).toBeNull();

  const rowMenu = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Chat options"]')!;
  await act(async () => rowMenu().click());
  expect(container.querySelector('[role="menuitem"]')).not.toBeNull();
  await act(async () => {
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  });
  expect(container.querySelector('[role="menuitem"]')).toBeNull();
});
