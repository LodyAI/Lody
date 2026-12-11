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
  const readinessRef = useRef<{
    popup: Window;
    dayReady: boolean;
    stylesReady: boolean;
    shown: boolean;
  } | null>(null);
  const markReady = useCallback(
    (part: 'dayReady' | 'stylesReady') => {
      if (readinessRef.current?.popup !== popup) {
        readinessRef.current = { popup, dayReady: false, stylesReady: false, shown: false };
      }
      const state = readinessRef.current;
      state[part] = true;
      if (state.shown || popup.closed || !state.dayReady || !state.stylesReady) return;
      state.shown = true;
      void getIpcServices()?.app.updateTodayCompanion(name, { type: 'show' }).catch(console.error);
    },
    [name, popup]
  );
  const handleDayReady = useCallback(() => markReady('dayReady'), [markReady]);
  const handleStylesReady = useCallback(() => markReady('stylesReady'), [markReady]);

  return (
    <PopupWindowShell
      target={{ host: 'electron', windowName: name, popup }}
      title={t('today.nav', 'Today')}
      onStylesReady={handleStylesReady}
    >
      <div id="root">
        <TodayWindowFrame>
          <TodayView
            target={target}
            onNavigate={navigate}
            standalone
            ownerWindow={popup}
            onDayReady={handleDayReady}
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
