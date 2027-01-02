import { useEffect, useRef, useState } from 'react';

/** What the form says about the handle. Only this waits for a pause: Create always uses the
 * current validation result. */
export function useWorkspaceSlugFeedback({
  name,
  slug,
  error,
  creating,
}: {
  name: string;
  slug: string;
  error: string | null;
  creating: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const onBlur = () => {
    clearTimeout(timer.current);
    setEditing(false);
  };
  const onEdit = () => {
    clearTimeout(timer.current);
    setEditing(true);
    timer.current = setTimeout(onBlur, 500);
  };

  // The availability query can report our own newly created workspace as taken.
  const show = !editing && !creating;
  return {
    error: !show || (error === 'required' && !name.trim()) ? null : error,
    showStatus: show && Boolean(slug) && !error,
    onEdit,
    onBlur,
  };
}
