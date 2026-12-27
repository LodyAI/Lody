import {
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
} from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Search, X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, radius, space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { usePlatform } from '@lody/platform/react';
import {
  botModeFeatureEnabledAtom,
  developerModeEnabledAtom,
  queuedMessageBehaviorAtom,
} from '@/atoms/settings';
import { useAppCapabilityCheck } from '@/lib/app-platform';
import { isConversationSearchAvailable } from '@/lib/conversation-search-native';
import { isImeComposingNativeKeyboardEvent } from '@/lib/ime';
import { isNativeAppShell, isNativeIOSAppShell } from '@/lib/native-platform';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { preloadSettingsPanel } from './settings-code';
import type { SettingsTabConfig } from './settings-tabs';
import type { SettingsTabId } from './settings-tab-ids';
import {
  buildHighlightSegments,
  buildSettingsSearchEntries,
  searchSettingsEntries,
  type SettingsSearchContext,
  type SettingsSearchEntry,
  type SettingsSearchResult,
} from './settings-search-index';
import { settingsSurface as surface } from './surface';

const styles = stylex.create({
  searchIcon: { width: '14px', height: '14px', flexShrink: 0 },
  clearButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 8%)`,
    },
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  clearIcon: { width: '12px', height: '12px' },
  sidebarList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  sidebarOption: {
    alignItems: 'flex-start',
    paddingBlock: space[1.5],
    minHeight: '36px',
  },
  sidebarOptionIcon: {
    marginTop: '2px',
  },
  optionBody: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    gap: '1px',
  },
  optionLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.bodySize,
    lineHeight: 1.35,
    color: colors.label,
  },
  optionBreadcrumb: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.captionSize,
    lineHeight: uiText.captionLeading,
    color: colors.tertiaryLabel,
  },
  matchMark: {
    fontWeight: 600,
    color: colors.label,
  },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[1],
    paddingInline: space[2],
    paddingBlock: space[4],
  },
  emptyMobile: {
    paddingInline: space[4],
    paddingBlock: space[5],
  },
  emptyTitle: {
    margin: 0,
    fontSize: uiText.bodySize,
    fontWeight: 500,
    color: colors.label,
  },
  emptyHint: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: 1.4,
    color: colors.secondaryLabel,
  },
  emptyClear: {
    marginTop: space[2],
  },
  mobileRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    width: '100%',
    minHeight: '52px',
    margin: 0,
    paddingInline: space[4],
    paddingBlock: '10px',
    borderWidth: 0,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: '1em',
    textAlign: 'start',
    cursor: 'pointer',
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 3%)`,
      ':active': `color-mix(in oklab, transparent, ${colors.label} 5%)`,
    },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  mobileRowDivider: {
    backgroundImage: `linear-gradient(to right, color-mix(in oklab, transparent, ${colors.label} 5.5%), color-mix(in oklab, transparent, ${colors.label} 5.5%))`,
    backgroundRepeat: 'no-repeat',
    backgroundSize: 'calc(100% - 68px) 1px',
    backgroundPosition: '52px 0',
  },
  mobileRowIcon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '24px',
    height: '24px',
    color: colors.secondaryLabel,
  },
  mobileGlyph: { width: '18px', height: '18px' },
  mobileLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.calloutSize,
    lineHeight: uiText.calloutLeading,
    color: colors.label,
  },
  mobileBreadcrumb: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  mobileChevron: {
    flexShrink: 0,
    width: '16px',
    height: '16px',
    color: colors.tertiaryLabel,
  },
});

export function useSettingsSearch(
  visibleTabs: readonly SettingsTabConfig[],
  options: { mobile?: boolean } = {}
) {
  const { mobile = false } = options;
  const { t, i18n } = useTranslation();
  const platform = usePlatform();
  const hasCapability = useAppCapabilityCheck();
  const developerModeEnabled = useAtomValue(developerModeEnabledAtom);
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const queuedMessageBehavior = useAtomValue(queuedMessageBehaviorAtom);
  const schedulesAllowed = useWorkspaceFeature('schedules');

  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const isNative = !isElectron && isNativeAppShell();
  const isNativeIOS = !isElectron && isNativeIOSAppShell();
  const conversationSearchAvailable = isConversationSearchAvailable();
  const e2eeWorkspacesAvailable =
    hasCapability('cloudAccount') && Boolean(platform.e2eeWorkspaces);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const searchContext = useMemo<SettingsSearchContext>(
    () => ({
      isElectron,
      isMobile: mobile,
      isNative,
      isNativeIOS,
      developerModeEnabled,
      botModeEnabled,
      schedulesAllowed,
      conversationSearchAvailable,
      queuedMessageBehavior,
      e2eeWorkspacesAvailable,
      hasCapability,
    }),
    [
      botModeEnabled,
      conversationSearchAvailable,
      developerModeEnabled,
      e2eeWorkspacesAvailable,
      hasCapability,
      isElectron,
      isNative,
      isNativeIOS,
      mobile,
      queuedMessageBehavior,
      schedulesAllowed,
    ]
  );

  const entries = useMemo(
    () =>
      buildSettingsSearchEntries(visibleTabs, searchContext, (key, defaultValue) =>
        defaultValue !== undefined ? t(key, defaultValue) : t(key)
      ),
    // `i18n.resolvedLanguage` ensures rebuilt labels when the user changes language inside Preferences.
    [i18n.resolvedLanguage, searchContext, t, visibleTabs]
  );

  const results = useMemo(() => searchSettingsEntries(entries, query), [entries, query]);
  const hasQuery = query.trim().length > 0;

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const moveSelection = useCallback(
    (delta: number) => {
      if (results.length === 0) return;
      setActiveIndex((prev) => (prev + delta + results.length) % results.length);
    },
    [results.length]
  );

  const clear = useCallback(() => {
    setQuery('');
    setActiveIndex(0);
  }, []);

  return {
    query,
    setQuery,
    clear,
    hasQuery,
    results,
    activeIndex: results.length > 0 ? Math.min(activeIndex, results.length - 1) : -1,
    setActiveIndex,
    moveSelection,
  };
}

export interface SettingsSearchInputProps {
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  onMoveSelection?: (delta: number) => void;
  onCommitSelection?: () => void;
  onEscapeWhenEmpty?: () => void;
  activeDescendantId?: string;
  listboxId?: string;
  size?: 'small' | 'medium';
}

export const SettingsSearchInput = forwardRef<HTMLInputElement, SettingsSearchInputProps>(
  function SettingsSearchInput(
    {
      value,
      onChange,
      onClear,
      onMoveSelection,
      onCommitSelection,
      onEscapeWhenEmpty,
      activeDescendantId,
      listboxId,
      size = 'small',
    },
    ref
  ) {
    const { t } = useTranslation();

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
      if (isImeComposingNativeKeyboardEvent(event.nativeEvent)) return;
      if (event.key === 'ArrowDown' && onMoveSelection) {
        event.preventDefault();
        event.stopPropagation();
        onMoveSelection(1);
        return;
      }
      if (event.key === 'ArrowUp' && onMoveSelection) {
        event.preventDefault();
        event.stopPropagation();
        onMoveSelection(-1);
        return;
      }
      if (event.key === 'Enter' && onCommitSelection && value.trim().length > 0) {
        event.preventDefault();
        event.stopPropagation();
        onCommitSelection();
        return;
      }
      if (event.key === 'Escape') {
        if (value.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          onClear();
        } else if (onEscapeWhenEmpty) {
          event.preventDefault();
          event.stopPropagation();
          onEscapeWhenEmpty();
        }
      }
    };

    return (
      <Input
        ref={ref}
        type="text"
        role="searchbox"
        size={size}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={handleKeyDown}
        autoComplete="off"
        spellCheck={false}
        aria-label={t('settings.search.ariaLabel', 'Search settings')}
        aria-controls={listboxId}
        aria-activedescendant={activeDescendantId}
        data-settings-search-input=""
        placeholder={t('settings.search.placeholder', 'Search settings...')}
        leading={<Search aria-hidden="true" {...stylex.props(styles.searchIcon)} />}
        trailing={
          value.length > 0 ? (
            <button
              type="button"
              aria-label={t('settings.search.clear', 'Clear search')}
              data-settings-search-clear=""
              onClick={onClear}
              {...stylex.props(styles.clearButton)}
            >
              <X aria-hidden="true" {...stylex.props(styles.clearIcon)} />
            </button>
          ) : undefined
        }
      />
    );
  }
);

function HighlightedText({ text, query }: { text: string; query: string }) {
  const segments = useMemo(() => buildHighlightSegments(text, query), [query, text]);
  return (
    <>
      {segments.map((segment, index) =>
        segment.match ? (
          <span key={index} {...stylex.props(styles.matchMark)}>
            {segment.text}
          </span>
        ) : (
          <span key={index}>{segment.text}</span>
        )
      )}
    </>
  );
}

export interface SettingsSearchResultsListProps {
  id?: string;
  query: string;
  results: readonly SettingsSearchResult[];
  tabs: readonly SettingsTabConfig[];
  activeIndex: number;
  variant: 'sidebar' | 'mobile';
  onActiveIndexChange?: (index: number) => void;
  onSelect: (entry: SettingsSearchEntry) => void;
  onClear?: () => void;
}

export function SettingsSearchResultsList({
  id,
  query,
  results,
  tabs,
  activeIndex,
  variant,
  onActiveIndexChange,
  onSelect,
  onClear,
}: SettingsSearchResultsListProps) {
  const { t } = useTranslation();
  const tabById = useMemo(() => {
    const map = new Map<SettingsTabId, SettingsTabConfig>();
    for (const tab of tabs) map.set(tab.id, tab);
    return map;
  }, [tabs]);

  if (results.length === 0) {
    return (
      <div
        data-settings-search-empty=""
        {...stylex.props(styles.empty, variant === 'mobile' && styles.emptyMobile)}
      >
        <p {...stylex.props(styles.emptyTitle)}>
          {t('settings.search.noResults', 'No matching settings')}
        </p>
        <p {...stylex.props(styles.emptyHint)}>
          {t('settings.search.noResultsHint', 'Try another keyword.')}
        </p>
        {onClear ? (
          <div {...stylex.props(styles.emptyClear)}>
            <Button type="button" variant="secondary" size="small" onClick={onClear}>
              {t('settings.search.clear', 'Clear search')}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      id={id}
      role="listbox"
      aria-label={t('settings.search.resultsLabel', 'Matching settings')}
      data-settings-search-results=""
      {...stylex.props(variant === 'sidebar' && styles.sidebarList)}
    >
      {results.map(({ entry }, index) => {
        const tab = tabById.get(entry.tabId);
        const Icon = tab?.icon;
        const selected = index === activeIndex;
        const optionId = id ? `${id}-option-${index}` : undefined;

        if (variant === 'mobile') {
          return (
            <button
              key={entry.id}
              id={optionId}
              type="button"
              role="option"
              aria-selected={selected}
              data-settings-search-result={entry.id}
              onPointerEnter={() => void preloadSettingsPanel(entry.tabId).catch(() => {})}
              onFocus={() => void preloadSettingsPanel(entry.tabId).catch(() => {})}
              onClick={() => onSelect(entry)}
              {...stylex.props(styles.mobileRow, index > 0 && styles.mobileRowDivider)}
            >
              {Icon ? (
                <span {...stylex.props(styles.mobileRowIcon)}>
                  <Icon {...stylex.props(styles.mobileGlyph)} aria-hidden="true" />
                </span>
              ) : null}
              <span {...stylex.props(styles.optionBody)}>
                <span {...stylex.props(styles.mobileLabel)}>
                  <HighlightedText text={entry.label} query={query} />
                </span>
                {entry.breadcrumb ? (
                  <span {...stylex.props(styles.mobileBreadcrumb)}>
                    <HighlightedText text={entry.breadcrumb} query={query} />
                  </span>
                ) : null}
              </span>
              <ChevronRight {...stylex.props(styles.mobileChevron)} aria-hidden="true" />
            </button>
          );
        }

        return (
          <button
            key={entry.id}
            id={optionId}
            type="button"
            role="option"
            aria-selected={selected}
            data-settings-search-result={entry.id}
            onPointerEnter={() => {
              onActiveIndexChange?.(index);
              void preloadSettingsPanel(entry.tabId).catch(() => {});
            }}
            onFocus={() => {
              onActiveIndexChange?.(index);
              void preloadSettingsPanel(entry.tabId).catch(() => {});
            }}
            onClick={() => onSelect(entry)}
            {...stylex.props(
              surface.listRow,
              styles.sidebarOption,
              selected && surface.listRowSelected
            )}
          >
            {Icon ? (
              <Icon
                {...stylex.props(
                  surface.listRowIcon,
                  styles.sidebarOptionIcon,
                  selected && surface.listRowIconSelected
                )}
                strokeWidth={1.75}
                aria-hidden="true"
              />
            ) : null}
            <span {...stylex.props(styles.optionBody)}>
              <span {...stylex.props(styles.optionLabel)}>
                <HighlightedText text={entry.label} query={query} />
              </span>
              {entry.breadcrumb ? (
                <span {...stylex.props(styles.optionBreadcrumb)}>
                  <HighlightedText text={entry.breadcrumb} query={query} />
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
