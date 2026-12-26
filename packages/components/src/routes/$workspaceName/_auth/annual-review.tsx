import { useEffect } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useSetAtom } from 'jotai';
import { annualReviewOpenAtom } from '@/atoms/annual-review';

export const Route = createFileRoute('/$workspaceName/_auth/annual-review')({
  component: AnnualReviewRoute,
});

/** The story opens over the workspace; its address leads home and opens it there. */
function AnnualReviewRoute() {
  const { workspaceName } = Route.useParams();
  const navigate = useNavigate();
  const setOpen = useSetAtom(annualReviewOpenAtom);
  useEffect(() => {
    setOpen(true);
    void navigate({ to: '/$workspaceName/chat', params: { workspaceName }, replace: true });
  }, [navigate, setOpen, workspaceName]);
  return null;
}
