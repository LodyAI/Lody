import type { SessionId } from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import { createFileRoute } from '@tanstack/react-router';
import { AppThemeShell } from '@/components/app-theme-shell';
import { BotDetail } from '@/components/project-mode/bot-detail';

const styles = stylex.create({
  root: { height: '100%' },
});

export const Route = createFileRoute('/$workspaceName/_auth/bots/$botId')({
  component: BotDetailRoute,
});

function BotDetailRoute() {
  const { workspaceName, botId } = Route.useParams();
  return (
    <AppThemeShell>
      <div {...stylex.props(styles.root)} data-window-workspace-ready={workspaceName}>
        <BotDetail botSessionId={botId as SessionId} />
      </div>
    </AppThemeShell>
  );
}
