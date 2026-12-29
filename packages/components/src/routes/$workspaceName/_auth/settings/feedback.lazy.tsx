import { createLazyFileRoute } from '@tanstack/react-router';
import { FeedbackSettingsComponent } from '@/components/settings/feedback-setting';

export const Route = createLazyFileRoute('/$workspaceName/_auth/settings/feedback')({
  component: FeedbackSettingsComponent,
});
