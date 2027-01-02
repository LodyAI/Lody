import { useMemo, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';

import { usePostHog } from '@/lib/posthog-context';

import { filterFuzzyOptions, shouldOfferOptionSearch } from '@/lib/fuzzy-option-filter';
import { withClassName } from '@/lib/stylex';
import { MenuSearchInput } from '@/ui/menu';
import { composerSurface } from './composer-surface';
import { capturePickerSearchSelected, type SearchPickerKind } from '@/lib/picker-search-analytics';

const styles = stylex.create({
  search: { minWidth: 'calc(var(--spacing) * 56)' },
  body: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  list: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
    overflowX: 'hidden',
    overflowY: 'auto',
    scrollbarGutter: 'auto',
  },
  groupLabel: {
    paddingTop: '6px',
    paddingBottom: '2px',
    paddingInline: '8px',
    fontSize: '11px',
    fontWeight: 600,
    letterSpacing: '0.02em',
    color: 'var(--color-muted-foreground, var(--muted-foreground))',
    userSelect: 'none',
  },
});

export type MenuSearchableOption = {
  value: string;
  label: string;
  description?: string;
  group?: string;
  disabled?: boolean;
};

export type MenuOptionSearchListProps<TOption extends MenuSearchableOption> = {
  options: ReadonlyArray<TOption>;
  /**
   * The row itself, so each menu keeps its own row grammar (icons, checks).
   * `select` is handed in rather than taken as a second prop: Enter on the
   * search field and a click on the row must be the same action, and two props
   * naming it separately is how they stop being.
   */
  renderOption: (option: TOption, select: () => void) => ReactNode;
  onSelect: (option: TOption) => void;
  searchPlaceholder: string;
  emptyText: string;
  /** Reports picks made after typing a search term (`picker/search_selected`). */
  searchAnalyticsPicker?: SearchPickerKind;
};

/**
 * Body for a menu whose option list can be long enough that scrolling it is not
 * a way to find anything — an agent provider may publish dozens of models.
 *
 * Renders as the whole content of a `Menu.Content` that holds its own overflow
 * (`overflow-y-hidden`): the search well stays put at the top of the popup's
 * inset while only the list below it scrolls. Below `OPTION_SEARCH_MIN_OPTIONS`
 * the field is not rendered at all and the list reads exactly as it did before.
 */
export function MenuOptionSearchList<TOption extends MenuSearchableOption>({
  options,
  renderOption,
  onSelect,
  searchPlaceholder,
  emptyText,
  searchAnalyticsPicker,
}: MenuOptionSearchListProps<TOption>) {
  const postHog = usePostHog();
  const [query, setQuery] = useState('');
  const searchable = shouldOfferOptionSearch(options.length);

  const filtered = useMemo(
    () =>
      filterFuzzyOptions(options, query, (option) => ({
        primary: option.label,
        // The id behind a pretty label and the provider's own blurb are worth
        // finding by, but never ahead of a visible name.
        secondary: [option.value, option.group, option.description],
      })),
    [options, query]
  );

  const grouped = useMemo(() => {
    // Keep relevance-sorted flat matches while actively searching; group by
    // vendor/category when browsing if at least two distinct groups exist.
    if (query.trim().length > 0) return null;
    const distinct = new Set<string>();
    for (const option of filtered) {
      if (option.group) distinct.add(option.group);
    }
    if (distinct.size < 2) return null;
    const buckets = new Map<string, TOption[]>();
    for (const option of filtered) {
      const key = option.group ?? '';
      const list = buckets.get(key);
      if (list) list.push(option);
      else buckets.set(key, [option]);
    }
    return [...buckets.entries()];
  }, [filtered, query]);

  const select = (option: TOption) => {
    if (searchAnalyticsPicker) {
      capturePickerSearchSelected(postHog, {
        picker: searchAnalyticsPicker,
        term: query,
        rank: filtered.indexOf(option),
        resultCount: filtered.length,
      });
    }
    onSelect(option);
  };

  const submitTopMatch = () => {
    const top = filtered.find((option) => !option.disabled);
    if (top) select(top);
  };

  return (
    <div {...stylex.props(styles.body)}>
      {searchable ? (
        <MenuSearchInput
          value={query}
          onValueChange={setQuery}
          placeholder={searchPlaceholder}
          onSubmit={submitTopMatch}
          // The width floor belongs to the field, not the list: a menu with no
          // search field keeps the menu surface's own narrow minimum.
          xstyle={styles.search}
        />
      ) : null}
      {/* `scroll-pro scrollbar-pro` are the app's global scrollbar skin. */}
      <div {...withClassName(stylex.props(styles.list), 'scroll-pro scrollbar-pro')}>
        {filtered.length === 0 ? (
          <div {...stylex.props(composerSurface.empty)}>{emptyText}</div>
        ) : grouped ? (
          grouped.map(([groupName, groupOptions]) => (
            <div key={groupName || '__ungrouped'}>
              {groupName ? <div {...stylex.props(styles.groupLabel)}>{groupName}</div> : null}
              {groupOptions.map((option) => renderOption(option, () => select(option)))}
            </div>
          ))
        ) : (
          filtered.map((option) => renderOption(option, () => select(option)))
        )}
      </div>
    </div>
  );
}
