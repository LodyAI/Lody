import { createFileRoute, Outlet, useMatchRoute } from '@tanstack/react-router';
import { useEffect } from 'react';

export const Route = createFileRoute('/$workspaceName/_auth/sessions')({
  component: SessionsRoute,
});

export function SessionsRoute() {
  const matchRoute = useMatchRoute();
  const navigate = Route.useNavigate();
  const { workspaceName } = Route.useParams();
  const isIndex = !!matchRoute({ to: '/$workspaceName/sessions', params: { workspaceName } });

  // Pending router updates re-render this route while chat loads. Redirect
  // once per index visit, without re-submitting the pending navigation.
  useEffect(() => {
    if (isIndex)
      void navigate({ to: '/$workspaceName/chat', params: { workspaceName }, replace: true });
  }, [isIndex, navigate, workspaceName]);

  return isIndex ? null : <Outlet />;
}
