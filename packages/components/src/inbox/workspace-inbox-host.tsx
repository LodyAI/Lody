import type { ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom } from '@/atoms';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { getCommandKeybindings, useCommand } from '@/lib/commands';
import { InboxProvider, useInboxActions } from './inbox-context';
import { BotCollabInboxSource } from './sources/bot-collab-inbox-source';
import { BotInboxSource } from './sources/bot-inbox-source';
import { BotChildAttentionSource } from './sources/bot-child-attention-source';
import { BotConversationInboxSource } from './sources/bot-conversation-inbox-source';
import { SessionInboxSource } from './sources/session-inbox-source';
import { TodayInboxSource } from './sources/today-inbox-source';

function InboxCommandBridge() {
  const { t } = useTranslation();
  const { toggle } = useInboxActions();

  useCommand({
    id: 'inbox.toggle',
    title: t('commands.inbox.toggle', 'Toggle Inbox'),
    titleKey: 'commands.inbox.toggle',
    category: 'Navigation',
    keybindings: getCommandKeybindings('inbox.toggle'),
    run: toggle,
  });

  return null;
}

/**
 * Composes the decoupled InboxProvider with all built-in workspace sources
 * (Bot decisions/tasks, cross-member Bot approvals, Session attention/unread,
 * and Today to-dos) plus the global `inbox.toggle` shortcut command.
 * Additional route-level or plugin sources can self-register anywhere inside
 * `children` via `useRegisterInboxSource`.
 *
 * Gated behind `botModeFeatureEnabledAtom` while Bot mode lives in hidden
 * developer Beta settings: when off, none of the sources, shortcut command, or
 * floating `GlobalInboxIsland` mount.
 */
export function WorkspaceInboxProvider({ children }: { children: ReactNode }) {
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);

  if (!botModeEnabled) {
    return <>{children}</>;
  }

  return (
    <InboxProvider scopeKey={workspaceId ?? null}>
      <InboxCommandBridge />
      <BotInboxSource />
      <BotChildAttentionSource />
      <BotConversationInboxSource />
      <BotCollabInboxSource />
      <SessionInboxSource />
      <TodayInboxSource />
      {children}
    </InboxProvider>
  );
}
