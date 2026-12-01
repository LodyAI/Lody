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
  onChange: (value: string) => void;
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
  /** Trigger content for the selected option; defaults to its label, or the placeholder. */
  renderValue?: (option: TOption) => ReactNode;
  /** Row content; defaults to the label. */
  renderOption?: (option: TOption) => ReactNode;
  optionEndContent?: (option: TOption) => ReactNode;
  /** Text a query also matches beyond the label and value (a provider name). */
  searchText?: (option: TOption) => ReadonlyArray<string | null | undefined>;
  'aria-invalid'?: boolean;
};

/**
 * A settings value picked from a list that can grow long — a model catalogue.
 * Short lists stay a plain `Select`; from `OPTION_SEARCH_MIN_OPTIONS` rows the
 * same trigger opens a list with a search field, ranked by the composer's
 * fuzzy matcher so `opus 5` and a model id the row does not show both find it.
 */
export function SearchableSelect<TOption extends SearchableSelectOption>(
  props: SearchableSelectProps<TOption>
) {
  const sections = useMemo<readonly SearchableSelectGroup<TOption>[]>(
    () => props.groups ?? [{ key: '', label: null, options: props.options ?? [] }],
    [props.groups, props.options]
  );
  const all = useMemo(() => sections.flatMap((section) => section.options), [sections]);
  return shouldOfferOptionSearch(all.length) ? (
    <SearchList {...props} sections={sections} all={all} />
  ) : (
    <PlainList {...props} sections={sections} all={all} />
  );
}

type ListProps<TOption extends SearchableSelectOption> = SearchableSelectProps<TOption> & {
  sections: readonly SearchableSelectGroup<TOption>[];
  all: readonly TOption[];
};

const labelOf = <TOption extends SearchableSelectOption>(
  all: readonly TOption[],
  value: string | null
) => all.find((option) => option.value === value);

function PlainList<TOption extends SearchableSelectOption>({
  value,
  onChange,
  sections,
  all,
  ariaLabel,
  placeholder,
  disabled,
  size,
  align,
  renderValue,
  renderOption,
  optionEndContent,
  'aria-invalid': ariaInvalid,
}: ListProps<TOption>) {
  const selected = labelOf(all, value);
  const rows = (options: readonly TOption[]) =>
    options.map((option) => (
      <Select.Item
        key={option.value}
        value={option.value}
        disabled={option.disabled}
        endContent={optionEndContent?.(option)}
      >
        {renderOption ? renderOption(option) : option.label}
      </Select.Item>
    ));
  return (
    <Select.Root
      items={all.map((option) => ({ value: option.value, label: option.label }))}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next != null) onChange(String(next));
      }}
    >
      <Select.Trigger size={size} aria-label={ariaLabel} aria-invalid={ariaInvalid}>
        {renderValue && selected ? (
          renderValue(selected)
        ) : (
          <Select.Value placeholder={placeholder} />
        )}
      </Select.Trigger>
      <Select.Content align={align}>
        {sections.map((section) =>
          section.label == null ? (
            rows(section.options)
          ) : (
            <Select.Group key={section.key}>
              <Select.GroupLabel>{section.label}</Select.GroupLabel>
              {rows(section.options)}
            </Select.Group>
          )
        )}
      </Select.Content>
    </Select.Root>
  );
}

function SearchList<TOption extends SearchableSelectOption>({
  value,
  onChange,
  sections,
  all,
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
  'aria-invalid': ariaInvalid,
}: ListProps<TOption>) {
  const [query, setQuery] = useState('');
  const matches = useMemo(() => {
    const ranked = filterFuzzyOptions(all, query, (option) => ({
      primary: option.label,
      secondary: [option.value, ...(searchText?.(option) ?? [])],
    }));
    return new Set(ranked);
  }, [all, query, searchText]);
  // Sections keep their order; a query only removes rows (and emptied sections).
  const visible = sections
    .map((section) => ({
      ...section,
      options: section.options.filter((option) => matches.has(option)),
    }))
    .filter((section) => section.options.length > 0);
  const visibleValues = visible.flatMap((section) => section.options.map((option) => option.value));
  const selected = labelOf(all, value);

  const rows = (options: readonly TOption[]) =>
    options.map((option) => (
      <Combobox.Item
        key={option.value}
        value={option.value}
        disabled={option.disabled}
        endContent={optionEndContent?.(option)}
      >
        {renderOption ? renderOption(option) : option.label}
      </Combobox.Item>
    ));

  return (
    <Combobox.Root
      items={all.map((option) => option.value)}
      filteredItems={visibleValues}
      inputValue={query}
      onInputValueChange={setQuery}
      onOpenChange={(open) => {
        if (!open) setQuery('');
      }}
      autoHighlight
      value={value}
      disabled={disabled}
      itemToStringLabel={(item: string) => labelOf(all, item)?.label ?? item}
      onValueChange={(next: string | null) => {
        if (next != null) onChange(next);
      }}
    >
      <Combobox.Button
        size={size}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid}
        placeholder={placeholder}
      >
        {renderValue && selected ? () => renderValue(selected) : undefined}
      </Combobox.Button>
      <Combobox.Content
        align={align}
        search={<Combobox.Search aria-label={searchPlaceholder} placeholder={searchPlaceholder} />}
        empty={<Combobox.Empty>{emptyText}</Combobox.Empty>}
      >
        {visible.map((section) =>
          section.label == null ? (
            rows(section.options)
          ) : (
            <Combobox.Group key={section.key}>
              <Combobox.GroupLabel>{section.label}</Combobox.GroupLabel>
              {rows(section.options)}
            </Combobox.Group>
          )
        )}
      </Combobox.Content>
    </Combobox.Root>
  );
}
