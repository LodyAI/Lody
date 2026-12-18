import { createLazyFileRoute, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { SchedulesWorkspace } from '@/components/schedules/schedules-workspace';
import { mobileHomeReturnTabAtom } from '@/atoms/mobile-home-state';
import { pendingDesktopScheduleModalAtom } from '@/atoms/schedules';
import { useIsMobile } from '@/hooks/use-mobile';

// One mount for the list and an open schedule. On desktop the detail is a
// modal over `/schedules`: deep links to `/schedules/$scheduleId` hand off to
// `pendingDesktopScheduleModalAtom` and replace the URL back to `/schedules` so
// the modal never occupies a history entry. On a phone the bare list is the
// home schedules tab, so this route only keeps the pushed editor.
export const Route = createLazyFileRoute('/$workspaceName/_auth/schedules')({
  component: SchedulesLayout,
});

function SchedulesLayout() {
  const { workspaceName } = Route.useParams();
  const { scheduleId } = useParams({ strict: false }) as { scheduleId?: string };
  const mobile = useIsMobile();
  const navigate = useNavigate();
  const setReturnTab = useSetAtom(mobileHomeReturnTabAtom);
  const setPendingDesktopModal = useSetAtom(pendingDesktopScheduleModalAtom);
  const redirectHome = mobile && !scheduleId;
  const redirectDesktopModal = !mobile && Boolean(scheduleId);

  useEffect(() => {
    if (!redirectHome) return;
    setReturnTab('schedules');
    void navigate({
      to: '/$workspaceName/chat',
      params: { workspaceName },
      replace: true,
    });
  }, [navigate, redirectHome, setReturnTab, workspaceName]);

  useEffect(() => {
    if (!redirectDesktopModal || !scheduleId) return;
    setPendingDesktopModal({ workspaceName, scheduleId });
    void navigate({
      to: '/$workspaceName/schedules',
      params: { workspaceName },
      replace: true,
    });
  }, [navigate, redirectDesktopModal, scheduleId, setPendingDesktopModal, workspaceName]);

  if (redirectHome) return null;
  return <SchedulesWorkspace scheduleId={mobile ? scheduleId : undefined} insetSafeArea />;
}
