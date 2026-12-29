import { createFileRoute } from '@tanstack/react-router';
import { lazy } from 'react';
import { RouteSuspense } from '@/components/route-suspense';
import { loadArchiveView } from '@/lib/workspace-route-code';

const LazyArchiveView = lazy(loadArchiveView);

export const Route = createFileRoute('/$workspaceName/_auth/archive')({
  component: ArchiveRoute,
});

function ArchiveRoute() {
  return (
    <RouteSuspense>
      <LazyArchiveView />
    </RouteSuspense>
  );
}
