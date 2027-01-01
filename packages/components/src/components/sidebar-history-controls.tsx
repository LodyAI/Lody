import { control } from '@lody/ui/tokens/scales.stylex';
import { themeSpace as appSpace } from '../style/theme-scale.stylex';
import { type ReactNode, memo, useContext, useSyncExternalStore } from 'react';
import { RailHeaderContext } from './workspace-frame';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Kbd } from '@lody/ui/kbd';
import { Tooltip } from '@lody/ui/tooltip';
import { cn } from '@lody/views/lib/cn';
import { mainPageAtWindowEdgeAtom, showNavigationSidebarAtom } from '@/atoms/layout-state';
import { commands, formatKeyBinding, type ShortcutCommandId } from '@/lib/commands';
import { CuidaSidebarExpandOutline } from './icons/cuida-sidebar-expand-outline';
import { sidebarSurface } from './sidebar-surface';

/**
 * The live binding for a command, formatted for this platform, or null when the
 * command is unbound (or not registered). Read from the registry rather than
 * `COMMAND_SHORTCUTS` so a rebound key is what the tooltip teaches.
 */
function useCommandShortcutLabel(id: ShortcutCommandId): string | null {
  const binding = useSyncExternalStore(
    (onChange) => commands.subscribe(onChange),
    // A string, not the array: `getKeybindingsFor` allocates, and an unstable
    // snapshot would re-render forever.
    () => commands.getKeybindingsFor(id)[0] ?? '',
    () => ''
  );
  return binding ? formatKeyBinding(binding) : null;
}

type NavigationAvailability = {
  canGoBack: boolean;
  canGoForward: boolean;
};

type WindowNavigation = {
  canGoBack: boolean;
  canGoForward: boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
};

const readNavigationAvailability = (): NavigationAvailability => {
  const navigation = (window as Window & { navigation?: WindowNavigation }).navigation;
  if (navigation && typeof navigation.canGoBack === 'boolean') {
    return { canGoBack: navigation.canGoBack, canGoForward: navigation.canGoForward };
  }
  return {
    canGoBack: window.history.length > 1,
    canGoForward: false,
  };
};

let navigationAvailabilitySnapshot: NavigationAvailability = {
  canGoBack: false,
  canGoForward: false,
};

const getNavigationAvailabilitySnapshot = (): NavigationAvailability => {
  const next = readNavigationAvailability();
  if (
    next.canGoBack === navigationAvailabilitySnapshot.canGoBack &&
    next.canGoForward === navigationAvailabilitySnapshot.canGoForward
  ) {
    return navigationAvailabilitySnapshot;
  }
  navigationAvailabilitySnapshot = next;
  return next;
};

const subscribeNavigationAvailability = (onStoreChange: () => void) => {
  window.addEventListener('popstate', onStoreChange);
  const navigation = (window as Window & { navigation?: WindowNavigation }).navigation;
  navigation?.addEventListener('currententrychange', onStoreChange);
  navigation?.addEventListener('navigate', onStoreChange);
  return () => {
    window.removeEventListener('popstate', onStoreChange);
    navigation?.removeEventListener('currententrychange', onStoreChange);
    navigation?.removeEventListener('navigate', onStoreChange);
  };
};

export function useNavigationAvailability(): NavigationAvailability {
  return useSyncExternalStore(
    subscribeNavigationAvailability,
    getNavigationAvailabilitySnapshot,
    () => navigationAvailabilitySnapshot
  );
}

function SidebarHeaderIconButton({
  label,
  shortcut,
  onClick,
  className,
  toggle = false,
  disabled = false,
  children,
}: {
  label: string;
  shortcut?: string | null;
  onClick?: () => void;
  className?: string;
  toggle?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      data-sidebar-toggle={toggle ? '' : undefined}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        stylex.props(sidebarSurface.iconButton, navStyles.button, disabled && navStyles.disabled)
          .className,
        className
      )}
    >
      {children}
    </button>
  );
  if (disabled) return button;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={button} />
      <Tooltip.Content side="bottom" xstyle={themeStyles.row}>
        <span>{label}</span>
        {shortcut ? <Kbd>{shortcut}</Kbd> : null}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

type HistoryProps = { onToggleSidebar?: () => void; className?: string };

// Non-rail pages still own their controls. In the shared frame reserve only
// their footprint so navigation stays put through transitions and lazy loads.
export function SidebarHistoryControls(props: HistoryProps) {
  const rail = useContext(RailHeaderContext);
  if (!rail) return <HistoryButtons {...props} />;
  return (
    <span
      aria-hidden
      {...stylex.props(
        navStyles.space,
        rail.mode === 'collapsed' && navStyles.collapsedSpace,
        rail.mode === 'page' && navStyles.pageSpace
      )}
    />
  );
}

export function HistoryButtons({
  onToggleSidebar,
  className,
  rail = false,
}: HistoryProps & { rail?: boolean }) {
  const { t } = useTranslation();
  const toggleShortcut = useCommandShortcutLabel('sidebar.toggle');
  const backShortcut = useCommandShortcutLabel('nav.back');
  const forwardShortcut = useCommandShortcutLabel('nav.forward');
  const { canGoBack, canGoForward } = useNavigationAvailability();
  const toggle = onToggleSidebar ? (
    <SidebarHeaderIconButton
      toggle
      label={t('commands.sidebar.toggle', 'Toggle Sidebar')}
      shortcut={toggleShortcut}
      onClick={() => onToggleSidebar()}
    >
      <CuidaSidebarExpandOutline {...stylex.props(themeStyles.glyph)} />
    </SidebarHeaderIconButton>
  ) : null;
  return (
    <Tooltip.Provider delay={400}>
      <div className={cn(stylex.props(navStyles.row).className, className)}>
        {!rail && toggle}
        <SidebarHeaderIconButton
          disabled={!canGoBack}
          label={t('commands.nav.back', 'Back')}
          shortcut={backShortcut}
          onClick={() => {
            if (!canGoBack) return;
            if (!commands.execute('nav.back')) window.history.back();
          }}
        >
          <ChevronLeft {...stylex.props(themeStyles.glyph)} strokeWidth={1.5} />
        </SidebarHeaderIconButton>
        <SidebarHeaderIconButton
          disabled={!canGoForward}
          label={t('commands.nav.forward', 'Forward')}
          shortcut={forwardShortcut}
          onClick={() => {
            if (!canGoForward) return;
            if (!commands.execute('nav.forward')) window.history.forward();
          }}
        >
          <ChevronRight {...stylex.props(themeStyles.glyph)} strokeWidth={1.5} />
        </SidebarHeaderIconButton>
        {rail && toggle}
      </div>
    </Tooltip.Provider>
  );
}

/**
 * Leaf subscriber for the hidden-sidebar expand + Back/Forward controls.
 * Keeps `mainPageAtWindowEdgeAtom` out of large page roots (`SessionDetail`,
 * `ChatLanding`) so Cmd+B never re-renders the whole conversation or landing tree.
 */
export const CollapsedSidebarHistoryControls = memo(function CollapsedSidebarHistoryControls({
  className,
}: {
  className?: string;
}) {
  const isLeftSidebarHidden = useAtomValue(mainPageAtWindowEdgeAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);
  if (!isLeftSidebarHidden) return null;
  return (
    <SidebarHistoryControls onToggleSidebar={() => showNavigationSidebar()} className={className} />
  );
});

const themeStyles = stylex.create({
  row: { display: 'flex', alignItems: 'center', gap: appSpace[1.5] },
  glyph: { height: appSpace[4], width: appSpace[4] },
});

const navStyles = stylex.create({
  // 28px controls, 2px gaps. Collapse drops Create, full pages also drop the toggle.
  space: { display: 'block', flexShrink: 0, width: 118 },
  collapsedSpace: { width: 88 },
  pageSpace: { width: 58 },
  button: { outline: 'none' },
  disabled: { pointerEvents: 'none', cursor: 'default', opacity: control.disabledOpacity },
  row: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: appSpace[0.5] },
});
