import { createLazyFileRoute } from '@tanstack/react-router';
import { BotSetting } from '@/components/settings/bot-setting';

export const Route = createLazyFileRoute('/$workspaceName/_auth/settings/bot')({
  component: BotSetting,
});
