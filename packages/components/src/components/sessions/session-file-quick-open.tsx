import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import { getBasename } from '@/lib';
import type { SessionFileProvider, SessionFileProviderEntry } from '@/lib/session-file-provider';
import { Dialog } from '@/ui/dialog';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/ui/command';
import { FileIcon } from '@/components/icons/file-icons';

export type SessionFileQuickOpenItem = {
  readonly path: string;
  readonly fileId?: string;
  readonly readonly?: boolean;
};

const QUICK_OPEN_VIRTUALIZE_THRESHOLD = 50;
const QUICK_OPEN_ROW_ESTIMATE_PX = 52;
const QUICK_OPEN_OVERSCAN = 8;
const EMPTY_QUICK_OPEN_FALLBACK_PATHS: readonly string[] = [];

const styles = stylex.create({
  dialog: { overflow: 'hidden' },
  listCap: { maxHeight: 420 },
  group: { padding: 'calc(var(--spacing) * 0)' },
  fileIcon: { width: '1rem', height: '1rem', flexShrink: 0 },
  fileDetails: { minWidth: 0, flex: 1 },
  basename: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.875rem',
    lineHeight: '1.25rem',
  },
  path: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'var(--font-mono)',
    fontSize: '11px',
    color: 'hsl(var(--muted-foreground))',
  },
  empty: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px',
    paddingInline: '12px',
    color: 'hsl(var(--muted-foreground))',
  },
  loadMoreBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px',
    paddingBlock: 'calc(var(--spacing) * 2)',
    paddingInline: '12px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'hsl(var(--border))',
  },
  virtualContainer: { position: 'relative', width: '100%' },
  /** A command row may shrink below its content, so a long path truncates. */
  item: { minWidth: 0, paddingBlock: 'calc(var(--spacing) * 2)' },
  /** The virtualized row is placed by the virtualizer. */
  virtualItem: {
    position: 'absolute',
    left: 0,
    top: 0,
    minWidth: 0,
    paddingBlock: 'calc(var(--spacing) * 2)',
  },
});

export function mapSessionFileProviderEntriesToQuickOpenItems(
  entries: readonly SessionFileProviderEntry[],
  limit?: number
): SessionFileQuickOpenItem[] {
  return sliceQuickOpenItems(entries, limit).map((entry) => ({
    path: entry.path,
    ...(entry.fileId === undefined ? {} : { fileId: entry.fileId }),
    ...(entry.readonly === undefined ? {} : { readonly: entry.readonly }),
  }));
}

export function filterSessionFileQuickOpenFallbackPaths(
  paths: readonly string[],
  query: string,
  limit?: number
): SessionFileQuickOpenItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  const normalizedPaths = [...new Set(paths.filter((path) => path.trim().length > 0))].sort(
    (left, right) => left.localeCompare(right)
  );
  const filtered = normalizedQuery
    ? normalizedPaths.filter((path) => path.toLowerCase().includes(normalizedQuery))
    : normalizedPaths;
  return sliceQuickOpenItems(filtered, limit).map((path) => ({ path }));
}

export function shouldVirtualizeSessionFileQuickOpenItems(
  itemCount: number,
  threshold = QUICK_OPEN_VIRTUALIZE_THRESHOLD
): boolean {
  return itemCount > threshold;
}

export async function loadSessionFileQuickOpenItems(input: {
  readonly provider?: SessionFileProvider | null;
  readonly fallbackPaths?: readonly string[];
  readonly query: string;
}): Promise<SessionFileQuickOpenItem[]> {
  if (!input.provider) {
    return filterSessionFileQuickOpenFallbackPaths(input.fallbackPaths ?? [], input.query);
  }
  const providerState = input.provider.getState();
  if (!providerState.ready) {
    throw new Error(providerState.message ?? 'Files are unavailable.');
  }
  const entries = await input.provider.searchFiles(input.query);
  return mapSessionFileProviderEntriesToQuickOpenItems(entries);
}

function sliceQuickOpenItems<T>(items: readonly T[], limit?: number): readonly T[] {
  if (limit === undefined) return items;
  return items.slice(0, limit);
}

export function SessionFileQuickOpen({
  open,
  onOpenChange,
  provider,
  providerPending,
  providerMessage,
  fallbackPaths = EMPTY_QUICK_OPEN_FALLBACK_PATHS,
  onOpenFile,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly provider?: SessionFileProvider | null;
  readonly providerPending?: boolean;
  readonly providerMessage?: string;
  readonly fallbackPaths?: readonly string[];
  readonly onOpenFile: (path: string) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<SessionFileQuickOpenItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const listViewportRef = useRef<HTMLDivElement | null>(null);
  const searchGeneration = useRef(0);

  useEffect(() => {
    if (!open) {
      setQuery('');
    }
  }, [open]);

  useEffect(() => {
    searchGeneration.current++;
    setLoadingMore(false);
    if (!open) return undefined;

    if (providerPending === true && !provider) {
      setItems([]);
      setLoading(true);
      setMessage(
        providerMessage ?? t('sessions.codeSession.connecting', 'Connecting to code session…')
      );
      return undefined;
    }

    if (!provider) {
      setLoading(false);
      setMessage(null);
      setItems(filterSessionFileQuickOpenFallbackPaths(fallbackPaths, query));
      return undefined;
    }

    let cancelled = false;
    setLoading(true);
    setMessage(null);

    void loadSessionFileQuickOpenItems({ provider, fallbackPaths, query })
      .then((nextItems) => {
        if (cancelled) return;
        setItems(nextItems);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setItems([]);
        setLoading(false);
        setMessage(error instanceof Error ? error.message : 'Failed to search files.');
      });

    return () => {
      cancelled = true;
    };
  }, [fallbackPaths, open, provider, providerMessage, providerPending, query, t]);

  const emptyLabel = useMemo(() => {
    if (loading) {
      return message ?? t('sessions.fileQuickOpen.loading', 'Loading files…');
    }
    if (message) {
      return message;
    }
    if (!provider && fallbackPaths.length === 0) {
      return t('sessions.fileQuickOpen.noIndex', 'No file index is available yet.');
    }
    return t('sessions.fileQuickOpen.empty', 'No matching files.');
  }, [fallbackPaths.length, loading, message, provider, t]);

  const searchPaging = provider?.getSearchPagingState?.(query) ?? null;
  const handleLoadMoreSearch = useCallback(() => {
    if (!provider?.loadMoreSearchFiles || loadingMore) return;
    const generation = searchGeneration.current;
    setLoadingMore(true);
    void provider
      .loadMoreSearchFiles(query)
      .then((entries) => {
        if (generation !== searchGeneration.current) return;
        setItems(mapSessionFileProviderEntriesToQuickOpenItems(entries));
      })
      .catch((error: unknown) => {
        if (generation !== searchGeneration.current) return;
        setItems([]);
        setMessage(error instanceof Error ? error.message : 'Failed to search files.');
      })
      .finally(() => {
        if (generation === searchGeneration.current) {
          setLoadingMore(false);
        }
      });
  }, [loadingMore, provider, query]);

  const handleSelect = (path: string) => {
    onOpenFile(path);
    onOpenChange(false);
  };
  const shouldVirtualizeItems = shouldVirtualizeSessionFileQuickOpenItems(items.length);
  const getVirtualItemKey = useCallback(
    (index: number) => items[index]?.fileId ?? items[index]?.path ?? index,
    [items]
  );
  const rowVirtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: items.length,
    getScrollElement: () => listViewportRef.current,
    estimateSize: () => QUICK_OPEN_ROW_ESTIMATE_PX,
    getItemKey: getVirtualItemKey,
    overscan: QUICK_OPEN_OVERSCAN,
    useAnimationFrameWithResizeObserver: true,
  });
  const virtualItems = rowVirtualizer.getVirtualItems();

  useEffect(() => {
    if (!open) return;
    listViewportRef.current?.scrollTo({ top: 0 });
  }, [open, provider, query]);

  const renderItem = (item: SessionFileQuickOpenItem) => (
    <>
      <FileIcon filePath={item.path} {...stylex.props(styles.fileIcon)} />
      <div {...stylex.props(styles.fileDetails)}>
        <div {...stylex.props(styles.basename)}>{getBasename(item.path)}</div>
        <div {...stylex.props(styles.path)}>{item.path}</div>
      </div>
    </>
  );

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content width="42rem" padding="none" xstyle={styles.dialog}>
        <Dialog.Title visuallyHidden>
          {t('sessions.fileQuickOpen.title', 'Quick open file')}
        </Dialog.Title>
        <Dialog.Description visuallyHidden>
          {t('sessions.fileQuickOpen.description', 'Search indexed files and open one.')}
        </Dialog.Description>
        <Command shouldFilter={false}>
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder={t('sessions.fileQuickOpen.placeholder', 'Search files…')}
          />
          <CommandList
            containerXstyle={styles.listCap}
            viewportXstyle={styles.listCap}
            viewportRef={listViewportRef}
          >
            <CommandEmpty>
              <div {...stylex.props(styles.empty)}>
                {loading ? <Spinner size="small" /> : null}
                <span>{emptyLabel}</span>
              </div>
            </CommandEmpty>
            {items.length > 0 && shouldVirtualizeItems ? (
              <CommandGroup xstyle={styles.group}>
                <div
                  {...stylex.props(styles.virtualContainer)}
                  style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
                >
                  {virtualItems.map((virtualItem) => {
                    const item = items[virtualItem.index];
                    if (!item) return null;
                    return (
                      <CommandItem
                        key={virtualItem.key}
                        value={item.path}
                        onSelect={() => handleSelect(item.path)}
                        xstyle={styles.virtualItem}
                        style={{
                          height: `${virtualItem.size}px`,
                          transform: `translateY(${virtualItem.start}px)`,
                          width: '100%',
                        }}
                      >
                        {renderItem(item)}
                      </CommandItem>
                    );
                  })}
                </div>
              </CommandGroup>
            ) : items.length > 0 ? (
              <CommandGroup>
                {items.map((item) => (
                  <CommandItem
                    key={item.fileId ?? item.path}
                    value={item.path}
                    onSelect={() => handleSelect(item.path)}
                    xstyle={styles.item}
                  >
                    {renderItem(item)}
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
          </CommandList>
          {searchPaging?.hasMore && !loading ? (
            <div {...stylex.props(styles.loadMoreBar)}>
              <Button
                type="button"
                variant="secondary"
                size="small"
                disabled={loadingMore || searchPaging.loadingMore}
                onClick={handleLoadMoreSearch}
              >
                {loadingMore || searchPaging.loadingMore
                  ? t('common.loading', 'Loading…')
                  : t('localProjects.add.loadMore', 'Load more')}
              </Button>
            </div>
          ) : null}
        </Command>
      </Dialog.Content>
    </Dialog.Root>
  );
}
