import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  openAnnualReviewAtom,
  currentWorkspaceSlugAtom,
  moveDesktopSettingsHistoryAtom,
  settingsDialogOpenAtom,
  toggleZenLayoutModeAtom,
} from '@/atoms';
import { isAnnualReviewSeason } from '@/lib/annual-review';
import { getCommandKeybindings, useCommand } from '@/lib/commands';
import { getAppCurrentPathWithSearch } from '@/lib/app-location';
import {
  isDesktopSettingsTopmost,
  isSettingsPath,
  resolveSettingsCloseTo,
} from '@/lib/settings-navigation';
import { useIsMobile } from '@/hooks/use-mobile';
import { useOpenSchedule } from '@/hooks/use-open-schedule';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { nextCycledTheme, useTheme } from '../theme-provider';

/**
 * App-shell commands that aren't tied to a single session: browser-style history
 * back/forward (⌘[ / ⌘] on desktop) and Open Settings (⌘, on web; desktop uses the
 * native menu's own ⌘, accelerator). Mounted once inside the authed layout so the
 * bindings are live app-wide. The Electron menu→command IPC bridge stays in
 * `ElectronMenuHandler`; this component just owns the command definitions.
 */
export function AppCommands() {
  const { t } = useTranslation();
  const router = useRouter();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const store = useStore();
  const isMobile = useIsMobile();
  const settingsModalOpen = useAtomValue(settingsDialogOpenAtom);
  const { openSchedule } = useOpenSchedule();
  const { openSettings, closeSettings } = useOpenSettings();
  const { theme, setTheme } = useTheme();
  const toggleZenLayoutMode = useSetAtom(toggleZenLayoutModeAtom);
  const openAnnualReview = useSetAtom(openAnnualReviewAtom);

  const moveHistory = (direction: 'back' | 'forward') => {
    if (!isMobile && store.get(settingsDialogOpenAtom)) {
      if (isDesktopSettingsTopmost(document)) {
        store.set(moveDesktopSettingsHistoryAtom, direction);
      }
      return;
    }
    window.history[direction]();
  };

  useCommand({
    id: 'nav.back',
    title: t('commands.nav.back', 'Back'),
    category: 'Navigation',
    keybindings: getCommandKeybindings('nav.back'),
    run: () => moveHistory('back'),
  });

  useCommand({
    id: 'nav.forward',
    title: t('commands.nav.forward', 'Forward'),
    category: 'Navigation',
    keybindings: getCommandKeybindings('nav.forward'),
    run: () => moveHistory('forward'),
  });

  useCommand({
    id: 'app.cycleTheme',
    title: t('commands.app.cycleTheme', 'Cycle Theme'),
    category: 'View',
    keybindings: getCommandKeybindings('app.cycleTheme'),
    run: () => {
      setTheme(nextCycledTheme(theme));
    },
  });

  useCommand({
    id: 'layout.toggleZenMode',
    title: t('commands.layout.toggleZenMode', 'Toggle Zen Layout'),
    category: 'View',
    keybindings: getCommandKeybindings('layout.toggleZenMode'),
    when: () => !isMobile,
    run: () => toggleZenLayoutMode(),
  });

  useCommand({
    id: 'schedules.open',
    title: t('commands.schedules.open', 'Open Schedules'),
    category: 'Workspace',
    keybindings: [],
    when: () => !!workspaceSlug,
    run: () => {
      if (workspaceSlug)
        void router.navigate({
          to: '/$workspaceName/schedules',
          params: { workspaceName: workspaceSlug },
        });
    },
  });
  useCommand({
    id: 'schedules.new',
    title: t('commands.schedules.new', 'New Schedule'),
    category: 'Workspace',
    keybindings: [],
    when: () => !!workspaceSlug,
    run: () => {
      openSchedule('new');
    },
  });

  useCommand(
    {
      id: 'annualReview.open',
      title: t('commands.annualReview.open', 'Since You Came'),
      titleKey: 'commands.annualReview.open',
      category: 'View',
      keybindings: [],
      when: () => !!workspaceSlug && isAnnualReviewSeason(),
      run: () => openAnnualReview(),
    },
    isAnnualReviewSeason()
  );

  // ⌘, toggles settings: open from anywhere (remembering where we came from so the
  // close can return there), or — when already on a settings page — close back to it.
  useCommand({
    id: 'workspace.openSettings',
    title: t('commands.workspace.openSettings', 'Open Settings'),
    category: 'Workspace',
    keybindings: getCommandKeybindings('workspace.openSettings'),
    when: () => Boolean(workspaceSlug),
    run: () => {
      if (!workspaceSlug) return;
      // Desktop: settings is a modal overlay — toggle it without leaving the page.
      if (!isMobile) {
        if (settingsModalOpen) {
          closeSettings();
        } else {
          openSettings();
        }
        return;
      }
      // Mobile: settings is a full-page route — toggle by navigating.
      // Read the location at command time instead of subscribing: this component
      // renders null and has no render-time need for it.
      const { pathname, search } = router.state.location;
      if (isSettingsPath(pathname, workspaceSlug)) {
        const closeTo = resolveSettingsCloseTo((search as { from?: string }).from);
        if (closeTo) {
          void router.navigate({ to: closeTo });
        } else {
          void router.navigate({
            to: '/$workspaceName/chat',
            params: { workspaceName: workspaceSlug },
          });
        }
        return;
      }
      void router.navigate({
        to: '/$workspaceName/settings',
        params: { workspaceName: workspaceSlug },
        search: { from: getAppCurrentPathWithSearch() },
      });
    },
  });

  return null;
}
