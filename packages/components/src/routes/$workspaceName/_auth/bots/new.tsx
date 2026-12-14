import * as stylex from '@stylexjs/stylex';
import { createFileRoute } from '@tanstack/react-router';
import { BotOnboarding } from '@/components/project-mode/bot-onboarding';

const styles = stylex.create({
  root: { height: '100%' },
});

export const Route = createFileRoute('/$workspaceName/_auth/bots/new')({
  component: NewBotRoute,
});

function NewBotRoute() {
  const { workspaceName } = Route.useParams();
  return (
    <div {...stylex.props(styles.root)} data-window-workspace-ready={workspaceName}>
      <BotOnboarding workspaceSlug={workspaceName} />
    </div>
  );
}
