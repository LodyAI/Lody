import type { ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom } from '@/atoms';
import { getCommandKeybindings, useCommand } from '@/lib/commands';
import { InboxProvider, useInbox } from './inbox-context';
import { BotCollabInboxSource } from './sources/bot-collab-inbox-source';
import { BotMetadataInboxSource } from './sources/bot-inbox-source';
import { SessionInboxSource } from './sources/session-inbox-source';
import { TodayInboxSource } from './sources/today-inbox-source';

function InboxCommandBridge() {
  const { t } = useTranslation();
  const inbox = useInbox();

  useCommand({
    id: 'inbox.toggle',
    title: t('commands.inbox.toggle', 'Toggle Inbox'),
    titleKey: 'commands.inbox.toggle',
    category: 'Navigation',
    keybindings: getCommandKeybindings('inbox.toggle'),
    run: () => {
      inbox.toggle();
    },
  });

  return null;
}

/**
 * Composes the decoupled InboxProvider with all built-in workspace sources
 * (Bot decisions/tasks, cross-member Bot approvals, Session attention/unread,
 * and Today to-dos) plus the global `inbox.toggle` shortcut command.
 * Additional route-level or plugin sources can self-register anywhere inside
 * `children` via `useRegisterInboxSource`.
 */
export function WorkspaceInboxProvider({ children }: { children: ReactNode }) {
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);

  return (
    <InboxProvider scopeKey={workspaceId ?? null}>
      <InboxCommandBridge />
      <BotMetadataInboxSource />
      <BotCollabInboxSource />
      <SessionInboxSource />
      <TodayInboxSource />
      {children}
    </InboxProvider>
  );
}
