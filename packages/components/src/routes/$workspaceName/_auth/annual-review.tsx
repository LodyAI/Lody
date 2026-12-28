import { useEffect } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useSetAtom } from 'jotai';
import { openAnnualReviewAtom } from '@/atoms/annual-review';
import { isAnnualReviewSeason } from '@/lib/annual-review';

export const Route = createFileRoute('/$workspaceName/_auth/annual-review')({
  component: AnnualReviewRoute,
});

/** The story opens over the workspace; its address leads home and, in season, opens it there. */
function AnnualReviewRoute() {
  const { workspaceName } = Route.useParams();
  const navigate = useNavigate();
  const openReview = useSetAtom(openAnnualReviewAtom);
  useEffect(() => {
    if (isAnnualReviewSeason()) openReview();
    void navigate({ to: '/$workspaceName/chat', params: { workspaceName }, replace: true });
  }, [navigate, openReview, workspaceName]);
  return null;
}
