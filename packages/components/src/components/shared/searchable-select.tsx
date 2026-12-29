import { useMemo, useState, type ReactNode } from 'react';
import { Combobox } from '@lody/ui/combobox';
import { Select } from '@lody/ui/select';
import { filterFuzzyOptions, shouldOfferOptionSearch } from '@/lib/fuzzy-option-filter';

export type SearchableSelectOption = {
  value: string;
  label: string;
  disabled?: boolean;
};

export type SearchableSelectGroup<TOption extends SearchableSelectOption> = {
  key: string;
  label: ReactNode;
  options: readonly TOption[];
};

export type SearchableSelectProps<TOption extends SearchableSelectOption> = {
  value: string | null;
  onChange: (value: string | null) => void;
  /** Flat list, or `groups` when the rows are sectioned; give one of the two. */
  options?: readonly TOption[];
  groups?: readonly SearchableSelectGroup<TOption>[];
  ariaLabel: string;
  searchPlaceholder: string;
  emptyText: string;
  placeholder?: string;
  disabled?: boolean;
  size?: 'small' | 'medium' | 'large';
  align?: 'start' | 'center' | 'end';
  /**
   * While a value is selected, an ungrouped first row offers the way back to
   * the unselected state; picking it reports `null` to `onChange`.
   */
  clearLabel?: string;
  /** Draws the clear row but keeps it inert — the machine cannot clear yet. */
  clearDisabled?: boolean;
  /** Trigger content for the selected option; defaults to its label, or the placeholder. */
  renderValue?: (option: TOption) => ReactNode;
  renderOption?: (option: TOption) => ReactNode;
  optionEndContent?: (option: TOption) => ReactNode;
  /** Text a query also matches beyond the label and value (a provider name). */
  searchText?: (option: TOption) => ReadonlyArray<string | null | undefined>;
};

type ListProps<TOption extends SearchableSelectOption> = SearchableSelectProps<TOption> & {
  sections: readonly SearchableSelectGroup<TOption>[];
  byValue: ReadonlyMap<string, TOption>;
};

/**
 * A `Select` that gains the composer's fuzzy search from `OPTION_SEARCH_MIN_OPTIONS`
 * rows. Short lists stay a `Select`: a Combobox popup without its search input
 * takes focus away from the rows, so the keyboard could no longer move through them.
 */
export function SearchableSelect<TOption extends SearchableSelectOption>(
  props: SearchableSelectProps<TOption>
) {
  const { groups, options } = props;
  const sections = useMemo<readonly SearchableSelectGroup<TOption>[]>(
    () => groups ?? [{ key: '', label: null, options: options ?? [] }],
    [groups, options]
  );
  const byValue = useMemo(
    () => new Map(sections.flatMap((section) => section.options.map((o) => [o.value, o] as const))),
    [sections]
  );
  const List = shouldOfferOptionSearch(byValue.size) ? SearchList : PlainList;
  return <List {...props} sections={sections} byValue={byValue} />;
}

function renderSections<TOption extends SearchableSelectOption>(
  sections: readonly SearchableSelectGroup<TOption>[],
  parts: typeof Select | typeof Combobox,
  row: (option: TOption) => ReactNode
) {
  return sections.map((section) =>
    section.label == null ? (
      section.options.map(row)
    ) : (
      <parts.Group key={section.key}>
        <parts.GroupLabel>{section.label}</parts.GroupLabel>
        {section.options.map(row)}
      </parts.Group>
    )
  );
}

/** The clear row's synthetic value; model selectors never contain a NUL. */
const CLEAR_VALUE = '\0clear';

function PlainList<TOption extends SearchableSelectOption>({
  value,
  onChange,
  sections,
  byValue,
  ariaLabel,
  placeholder,
  clearLabel,
  clearDisabled,
  disabled,
  size,
  align,
  renderValue,
  renderOption,
  optionEndContent,
}: ListProps<TOption>) {
  const selected = value == null ? undefined : byValue.get(value);
  const items = useMemo(
    () => [...byValue.values()].map((option) => ({ value: option.value, label: option.label })),
    [byValue]
  );
  return (
    <Select.Root
      items={items}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next === CLEAR_VALUE) onChange(null);
        else if (next != null) onChange(String(next));
      }}
    >
      <Select.Trigger size={size} aria-label={ariaLabel}>
        {renderValue && selected ? (
          renderValue(selected)
        ) : (
          <Select.Value placeholder={placeholder} />
        )}
      </Select.Trigger>
      <Select.Content align={align}>
        {clearLabel != null && value != null ? (
          <Select.Item value={CLEAR_VALUE} disabled={clearDisabled}>
            {clearLabel}
          </Select.Item>
        ) : null}
        {renderSections(sections, Select, (option) => (
          <Select.Item
            key={option.value}
            value={option.value}
            disabled={option.disabled}
            endContent={optionEndContent?.(option)}
          >
            {renderOption ? renderOption(option) : option.label}
          </Select.Item>
        ))}
      </Select.Content>
    </Select.Root>
  );
}

function SearchList<TOption extends SearchableSelectOption>({
  value,
  onChange,
  sections,
  byValue,
  ariaLabel,
  searchPlaceholder,
  emptyText,
  placeholder,
  disabled,
  size,
  align,
  renderValue,
  renderOption,
  optionEndContent,
  searchText,
  clearLabel,
  clearDisabled,
}: ListProps<TOption>) {
  const [query, setQuery] = useState('');
  const clearOffered = clearLabel != null && value != null;
  const allValues = useMemo(
    () => (clearOffered ? [CLEAR_VALUE, ...byValue.keys()] : [...byValue.keys()]),
    [byValue, clearOffered]
  );
  const matches = useMemo(
    () =>
      new Set(
        filterFuzzyOptions([...byValue.values()], query, (option) => ({
          primary: option.label,
          secondary: [option.value, ...(searchText?.(option) ?? [])],
        }))
      ),
    [byValue, query, searchText]
  );
  const visible = sections
    .map((section) => ({
      ...section,
      options: section.options.filter((option) => matches.has(option)),
    }))
    .filter((section) => section.options.length > 0);
  const selected = value == null ? undefined : byValue.get(value);

  return (
    <Combobox.Root
      items={allValues}
      filteredItems={[
        ...(clearOffered ? [CLEAR_VALUE] : []),
        ...visible.flatMap((section) => section.options.map((option) => option.value)),
      ]}
      inputValue={query}
      onInputValueChange={setQuery}
      onOpenChange={(open) => {
        if (!open) setQuery('');
      }}
      autoHighlight
      value={value}
      disabled={disabled}
      itemToStringLabel={(item: string) =>
        item === CLEAR_VALUE ? (clearLabel ?? item) : (byValue.get(item)?.label ?? item)
      }
      onValueChange={(next: string | null) => {
        if (next === CLEAR_VALUE) onChange(null);
        else if (next != null) onChange(next);
      }}
    >
      <Combobox.Button size={size} aria-label={ariaLabel} placeholder={placeholder}>
        {renderValue && selected ? () => renderValue(selected) : undefined}
      </Combobox.Button>
      <Combobox.Content
        align={align}
        search={<Combobox.Search aria-label={searchPlaceholder} placeholder={searchPlaceholder} />}
        empty={<Combobox.Empty>{emptyText}</Combobox.Empty>}
      >
        {clearOffered ? (
          <Combobox.Item value={CLEAR_VALUE} disabled={clearDisabled}>
            {clearLabel}
          </Combobox.Item>
        ) : null}
        {renderSections(visible, Combobox, (option) => (
          <Combobox.Item
            key={option.value}
            value={option.value}
            disabled={option.disabled}
            endContent={optionEndContent?.(option)}
          >
            {renderOption ? renderOption(option) : option.label}
          </Combobox.Item>
        ))}
      </Combobox.Content>
    </Combobox.Root>
  );
}
