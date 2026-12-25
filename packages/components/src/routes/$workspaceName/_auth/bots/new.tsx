import * as stylex from '@stylexjs/stylex';
import { createFileRoute, Navigate } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { BotOnboarding } from '@/components/bot/bot-onboarding';

const styles = stylex.create({
  root: { height: '100%' },
});

export const Route = createFileRoute('/$workspaceName/_auth/bots/new')({
  component: NewBotRoute,
});

function NewBotRoute() {
  const { workspaceName } = Route.useParams();
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);

  if (!botModeEnabled) {
    return <Navigate to="/$workspaceName/chat" params={{ workspaceName }} replace />;
  }

  return (
    <div {...stylex.props(styles.root)} data-window-workspace-ready={workspaceName}>
      <BotOnboarding workspaceSlug={workspaceName} />
    </div>
  );
}
