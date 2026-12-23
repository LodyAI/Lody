import { createLazyFileRoute, Navigate } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { BotSetting } from '@/components/settings/bot-setting';

export const Route = createLazyFileRoute('/$workspaceName/_auth/settings/bot')({
  component: BotSettingsRoute,
});

export function BotSettingsRoute() {
  const { workspaceName } = Route.useParams();
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);

  if (!botModeEnabled) {
    return (
      <Navigate
        to="/$workspaceName/settings/agents"
        params={{ workspaceName }}
        search={(previous) => previous}
        replace
      />
    );
  }

  return <BotSetting />;
}
