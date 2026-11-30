/* The landing's desktop product stage: the Lody app's current shell rebuilt as
   site-owned display parts on `@lody/ui` primitives. Core navigation is live
   (open sessions, expand parents, menus, share sheet, linked PRs, PR switch,
   terminal tabs); everything else is a static rendering. */

import * as stylex from '@stylexjs/stylex';
import { useEffect, useState } from 'react';
import { ThemeRoot } from '@lody/ui/theme';
import { colors } from '@lody/ui/tokens/colors.stylex';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { STAGE_CHROME } from './chrome-copy';
import { StageHome } from './home';
import { StagePanel } from './panel';
import { stageScenario } from './scenario';
import { StageSessionView } from './session';
import { StageSidebar } from './sidebar';

const s = stylex.create({
  shell: {
    display: 'flex',
    width: '100%',
    height: '100%',
    overflow: 'hidden',
    backgroundColor: colors.background,
    color: colors.label,
    fontFamily: 'var(--site-sans)',
    textAlign: 'start',
    '--ui-font-size': '13px',
  },
  main: { display: 'flex', flex: 1, minWidth: 0, height: '100%' },
  session: { flex: 1, minWidth: 0 },
});

function useSiteDark(): boolean {
  const [dark, setDark] = useState(true);
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setDark(root.classList.contains('dark'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

export function LandingStage({ locale }: { locale: SiteLocale }) {
  const chrome = STAGE_CHROME[locale];
  const scenario = stageScenario(locale);
  const dark = useSiteDark();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);

  const isOpenable = (id: string) => Boolean(scenario.sessions[id]);
  const open = (id: string | null) => setSelectedId(id && isOpenable(id) ? id : null);
  const session = selectedId ? scenario.sessions[selectedId] : undefined;
  const tabIds = [scenario.parentId, ...scenario.childIds];

  return (
    <ThemeRoot mode={dark ? 'dark' : 'light'}>
      <div {...stylex.props(s.shell)}>
        <StageSidebar
          chrome={chrome}
          scenario={scenario}
          selectedId={selectedId}
          isOpenable={isOpenable}
          onSelect={open}
        />
        <div {...stylex.props(s.main)}>
          {session ? (
            <>
              <div {...stylex.props(s.session)}>
                <StageSessionView
                  chrome={chrome}
                  scenario={scenario}
                  session={session}
                  tabIds={tabIds}
                  panelOpen={panelOpen}
                  onOpen={open}
                  onTogglePanel={() => setPanelOpen(true)}
                />
              </div>
              {panelOpen ? (
                <StagePanel
                  chrome={chrome}
                  scenario={scenario}
                  dark={dark}
                  onClose={() => setPanelOpen(false)}
                />
              ) : null}
            </>
          ) : (
            <div {...stylex.props(s.session)}>
              <StageHome chrome={chrome} scenario={scenario} onOpen={open} />
            </div>
          )}
        </div>
      </div>
    </ThemeRoot>
  );
}
