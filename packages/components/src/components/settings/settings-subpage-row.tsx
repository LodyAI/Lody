import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MobileSettingsRow } from '@/components/mobile/mobile-settings-row';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useIsMobile } from '@/hooks/use-mobile';
import { CompactLinkRow } from './compact-layout';
import { preloadSettingsPanel } from './settings-code';
import type { SettingsTabId } from './settings-tabs';
import { useVisibleSettingsTabs } from './use-visible-settings-tabs';

/** The given sub-pages that can open here, in the given order. */
export function useAvailableSettingsSubpages(tabIds: SettingsTabId[]): SettingsTabId[] {
  const isMobile = useIsMobile();
  const visible = useVisibleSettingsTabs();
  return tabIds.filter((id) => {
    const tab = visible.find((candidate) => candidate.id === id);
    return tab !== undefined && !(isMobile && tab.desktopOnly);
  });
}

/**
 * The row on a parent page that opens one of its sub-pages (a tab with
 * `parent`). It is absent wherever that sub-page cannot open, by the same
 * rules that decide which tabs are visible.
 */
export function SettingsSubpageRow({
  tabId,
  hasDivider = false,
}: {
  tabId: SettingsTabId;
  /** Mobile rows only: a divider above this row inside its group. */
  hasDivider?: boolean;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const { openSettings } = useOpenSettings();
  const available = useAvailableSettingsSubpages([tabId]).length > 0;
  const tab = useVisibleSettingsTabs().find((candidate) => candidate.id === tabId);
  if (!tab || !available) return null;
  const warm = () => void preloadSettingsPanel(tab.id).catch(() => {});
  if (isMobile) {
    return (
      <MobileSettingsRow
        label={t(tab.labelKey)}
        hasDivider={hasDivider}
        onClick={() => openSettings(tab.id)}
        trailing={<ChevronRight size={16} aria-hidden="true" />}
      />
    );
  }
  return (
    <CompactLinkRow
      to="open"
      label={t(tab.labelKey)}
      data-settings-subpage={tab.id}
      onPointerEnter={warm}
      onFocus={warm}
      onClick={() => openSettings(tab.id)}
    />
  );
}
