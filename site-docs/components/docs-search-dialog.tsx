import { createContentHighlighter } from 'fumadocs-core/search';
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SearchItemType,
  type SharedProps,
} from 'fumadocs-ui/components/dialog/search';
import { useI18n } from 'fumadocs-ui/contexts/i18n';
import { useEffect, useMemo, useState } from 'react';
import { SITE_LOCALE_META, type SiteLocale } from '@site/src/site-pages/shared';

type SearchEntry = {
  id: string;
  locale: SiteLocale;
  url: string;
  title: string;
  description: string;
  content: string;
};

type IndexedEntry = Omit<SearchEntry, 'content'> & {
  normalized: Pick<SearchEntry, 'title' | 'description' | 'content'>;
};

// Keep only the most recent locale. Normalize its text once rather than on
// every keypress, especially for long documents and slower phones.
let indexRequest: { locale: SiteLocale; data: Promise<IndexedEntry[]> } | undefined;
function loadIndex(locale: SiteLocale) {
  if (indexRequest?.locale === locale) return indexRequest.data;
  const data = fetch('/docs-search-' + locale + '.json')
    .then(async (response) => {
      if (!response.ok)
        throw new Error('Unable to load docs search index (' + response.status + ')');
      const entries = (await response.json()) as SearchEntry[];
      return entries.map(({ content, ...entry }) => ({
        ...entry,
        normalized: {
          title: normalize(entry.title),
          description: normalize(entry.description),
          content: normalize(content),
        },
      }));
    })
    .catch((error: unknown) => {
      if (indexRequest?.data === data) indexRequest = undefined;
      throw error;
    });
  indexRequest = { locale, data };
  return data;
}

function normalize(value: string) {
  return value.normalize('NFKC').toLocaleLowerCase();
}

function rankEntry(entry: IndexedEntry, terms: string[]) {
  const { title, description, content } = entry.normalized;
  if (
    !terms.every(
      (term) => title.includes(term) || description.includes(term) || content.includes(term)
    )
  ) {
    return null;
  }

  return terms.reduce((score, term) => {
    if (title === term) return score + 120;
    if (title.startsWith(term)) return score + 80;
    if (title.includes(term)) return score + 60;
    if (description.includes(term)) return score + 30;
    return score + 10;
  }, 0);
}

export function DocsSearchDialog(props: SharedProps) {
  const { locale } = useI18n();
  const activeLocale: SiteLocale =
    locale && locale in SITE_LOCALE_META ? (locale as SiteLocale) : 'en';
  const [search, setSearch] = useState('');
  const [entries, setEntries] = useState<IndexedEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (!props.open) return undefined;

    let active = true;
    setIsLoading(true);
    void loadIndex(activeLocale)
      .then((index) => {
        if (active) setEntries(index);
      })
      .catch((error: unknown) => {
        console.error('Failed to load docs search index', error);
        if (active) setEntries([]);
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [props.open, activeLocale]);

  const results = useMemo<SearchItemType[] | null>(() => {
    const query = normalize(search.trim());
    if (query.length === 0) return null;

    const terms = query.split(/\s+/u).filter(Boolean);
    const highlighter = createContentHighlighter(terms.join(' '));

    const collatorLocale = SITE_LOCALE_META[activeLocale].bcp47;

    return entries
      .filter((entry) => entry.locale === activeLocale)
      .map((entry) => ({ entry, score: rankEntry(entry, terms) }))
      .filter((result): result is { entry: IndexedEntry; score: number } => result.score !== null)
      .sort(
        (a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title, collatorLocale)
      )
      .slice(0, 12)
      .map(({ entry }) => ({
        id: entry.id,
        type: 'page' as const,
        url: entry.url,
        content: highlighter.highlightMarkdown(entry.title),
        breadcrumbs: [entry.description],
      }));
  }, [entries, activeLocale, search]);

  return (
    <SearchDialog {...props} search={search} onSearchChange={setSearch} isLoading={isLoading}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList items={results} />
      </SearchDialogContent>
    </SearchDialog>
  );
}
