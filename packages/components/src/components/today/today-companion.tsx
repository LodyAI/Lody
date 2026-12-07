import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TodayDesktopTarget } from '@/lib/desktop-window';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { PopupWindowShell } from '@/lib/popup-window-portal';
import { TodayView, type TodayViewTarget } from './today-view';
import { TodayWindowFrame } from './today-window';

export function TodayCompanion({
  name,
  popup,
  initialTarget,
}: {
  name: string;
  popup: Window;
  initialTarget: TodayDesktopTarget;
}) {
  const { t } = useTranslation();
  const [target, setTarget] = useState<TodayViewTarget>(initialTarget);
  const navigate = (next: TodayViewTarget) => {
    setTarget(next);
    void getIpcServices()
      ?.app.updateTodayCompanion(name, {
        type: 'target',
        target: { workspace: initialTarget.workspace, member: next.member, date: next.date },
      })
      .catch(console.error);
  };
  const [pinned, setPinned] = useState(false);
  const ready = useRef(false);
  const show = useCallback(() => {
    if (ready.current) return;
    ready.current = true;
    void getIpcServices()?.app.updateTodayCompanion(name, { type: 'show' }).catch(console.error);
  }, [name]);

  return (
    <PopupWindowShell
      target={{ host: 'electron', windowName: name, popup }}
      title={t('today.nav', 'Today')}
    >
      <div id="root">
        <TodayWindowFrame>
          <TodayView
            target={target}
            onNavigate={navigate}
            standalone
            ownerWindow={popup}
            onDayReady={show}
            pinned={pinned}
            onTogglePin={() => {
              void getIpcServices()
                ?.app.updateTodayCompanion(name, { type: 'pin', pinned: !pinned })
                .then(setPinned)
                .catch(console.error);
            }}
          />
        </TodayWindowFrame>
      </div>
    </PopupWindowShell>
  );
}
