import { createLazyFileRoute, Navigate } from '@tanstack/react-router';

// Appearance is part of Preferences; the old address keeps working.
export const Route = createLazyFileRoute('/$workspaceName/_auth/settings/appearance')({
  component: LegacyAppearanceSettingsRoute,
});

function LegacyAppearanceSettingsRoute() {
  const { workspaceName } = Route.useParams();
  return (
    <Navigate
      to="/$workspaceName/settings/preferences"
      params={{ workspaceName }}
      search={(previous) => previous}
      replace
    />
  );
}
