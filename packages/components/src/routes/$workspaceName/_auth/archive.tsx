import { createFileRoute } from '@tanstack/react-router';
import { lazy, useRef } from 'react';
import { RouteSuspense } from '@/components/route-suspense';
import { loadArchiveView, peekArchiveView } from '@/lib/workspace-route-code';

const LazyArchiveView = lazy(loadArchiveView);

export const Route = createFileRoute('/$workspaceName/_auth/archive')({
  component: ArchiveRoute,
});

function ArchiveRoute() {
  const ArchiveView = useRef(peekArchiveView() ?? LazyArchiveView).current;
  return (
    <RouteSuspense>
      <ArchiveView />
    </RouteSuspense>
  );
}
