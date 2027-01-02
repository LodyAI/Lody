import type { BotId } from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import { createFileRoute, Navigate } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { AppThemeShell } from '@/components/app-theme-shell';
import { BotDetail } from '@/components/bot/bot-detail';

const styles = stylex.create({
  root: { height: '100%' },
});

export const Route = createFileRoute('/$workspaceName/_auth/bots/$botId')({
  validateSearch: (search: Record<string, unknown>): { chatId?: string } => ({
    ...(typeof search.chatId === 'string' && search.chatId.trim()
      ? { chatId: search.chatId.trim() }
      : {}),
  }),
  component: BotDetailRoute,
});

function BotDetailRoute() {
  const { workspaceName, botId } = Route.useParams();
  const { chatId } = Route.useSearch();
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);

  if (!botModeEnabled) {
    return <Navigate to="/$workspaceName/chat" params={{ workspaceName }} replace />;
  }

  return (
    <AppThemeShell>
      <div {...stylex.props(styles.root)} data-window-workspace-ready={workspaceName}>
        <BotDetail botId={botId as BotId} chatId={chatId} />
      </div>
    </AppThemeShell>
  );
}
