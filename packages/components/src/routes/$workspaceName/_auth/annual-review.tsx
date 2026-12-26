import { useEffect } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useSetAtom } from 'jotai';
import { openAnnualReviewAtom } from '@/atoms/annual-review';

export const Route = createFileRoute('/$workspaceName/_auth/annual-review')({
  component: AnnualReviewRoute,
});

/** The story opens over the workspace; its address leads home and opens it there. */
function AnnualReviewRoute() {
  const { workspaceName } = Route.useParams();
  const navigate = useNavigate();
  const openReview = useSetAtom(openAnnualReviewAtom);
  useEffect(() => {
    openReview();
    void navigate({ to: '/$workspaceName/chat', params: { workspaceName }, replace: true });
  }, [navigate, openReview, workspaceName]);
  return null;
}
