import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useAtomValue } from 'jotai';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import { Command as CommandPrimitive } from 'cmdk';
import { Search, X } from 'lucide-react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { isImeComposingNativeKeyboardEvent } from '@/lib/ime';
import { machineRpcKeys, useLodyQueryClient } from '@/lib/query-client';
import type { SessionFileProvider, SessionFileProviderEntry } from '@/lib/session-file-provider';
import { Dialog } from '@/ui/dialog';
import { Command, CommandItem, CommandList } from '@/ui/command';
import { FileIcon } from '@/components/icons/file-icons';

export type SessionFileQuickOpenItem = {
  readonly path: string;
  readonly fileId?: string;
  readonly readonly?: boolean;
};

const QUICK_OPEN_VIRTUALIZE_THRESHOLD = 50;
const QUICK_OPEN_ROW_ESTIMATE_PX = 48;
const QUICK_OPEN_OVERSCAN = 8;
const EMPTY_QUICK_OPEN_FALLBACK_PATHS: readonly string[] = [];
const EMPTY_QUICK_OPEN_ITEMS: readonly SessionFileQuickOpenItem[] = [];

function readProviderInstanceId(provider: SessionFileProvider): string | null {
  if (!('instanceId' in provider)) return null;
  const candidate = (provider as SessionFileProvider & { readonly instanceId?: unknown })
    .instanceId;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

const PANEL_Z_INDEX = 'var(--z-command-palette, 85)';
const PANEL_STYLE = {
  insetBlockStart: '14vh',
  transform: 'translate(-50%, 0)',
  maxHeight: 'min(540px, 74vh)',
  zIndex: PANEL_Z_INDEX,
} as const;
const BACKDROP_STYLE = { zIndex: PANEL_Z_INDEX } as const;
const styles = stylex.create({
  dialog: { overflow: 'hidden' },
  command: { height: 'auto', minHeight: 0 },
  field: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    height: '52px',
    flexShrink: 0,
    paddingInline: space[4],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  icon: { flexShrink: 0, width: '16px', height: '16px', color: colors.tertiaryLabel },
  input: {
    flexGrow: 1,
    minWidth: 0,
    height: '100%',
    padding: 0,
    borderWidth: 0,
    outlineStyle: 'none',
    boxShadow: 'none',
    backgroundColor: 'transparent',
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.calloutSize,
    '::placeholder': { color: colors.tertiaryLabel },
    '@media (forced-colors: active)': { outlineStyle: 'auto' },
  },
  listCap: { maxHeight: 'calc(min(540px, 74vh) - 86px)', minHeight: 0 },
  results: { padding: space[1.5] },
  item: {
    height: QUICK_OPEN_ROW_ESTIMATE_PX,
    minWidth: 0,
    paddingInline: space[3],
    gap: space[3],
    borderRadius: radius.small,
  },
  virtualContainer: { position: 'relative' },
  virtualItem: { position: 'absolute', top: 0, left: 0, width: '100%' },
  fileDetails: { minWidth: 0, flex: 1 },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  basename: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
  },
  path: {
    fontFamily: 'var(--font-mono, monospace)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  match: {
    fontWeight: 600,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 14%)`,
    color: colors.label,
  },
  readOnly: { flexShrink: 0, color: popup.hint, fontSize: text.captionSize },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    minHeight: '160px',
    overflowY: 'auto',
    padding: space[4],
    fontSize: text.subheadlineSize,
    textAlign: 'center',
    overflowWrap: 'anywhere',
    color: colors.secondaryLabel,
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    height: '34px',
    paddingInline: space[4],
    gap: space[2],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    userSelect: 'none',
    whiteSpace: 'nowrap',
  },
  hints: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    '@media (max-width: 480px)': { display: 'none' },
  },
  key: { color: colors.secondaryLabel },
  end: { marginInlineStart: 'auto', fontVariantNumeric: 'tabular-nums' },
});

// Match the whole path so a query crossing the final slash marks both lines.
function highlightPath(path: string, pattern: RegExp | null, start: number, end: number) {
  if (!pattern) return path.slice(start, end);
  const parts: ReactNode[] = [];
  let cursor = start;
  for (const match of path.matchAll(pattern)) {
    const from = Math.max(match.index, start);
    const to = Math.min(match.index + match[0].length, end);
    if (from >= to) continue;
    if (from > cursor) parts.push(path.slice(cursor, from));
    parts.push(
      <mark key={from} {...stylex.props(styles.match)}>
        {path.slice(from, to)}
      </mark>
    );
    cursor = to;
  }
  if (parts.length === 0) return path.slice(start, end);
  if (cursor < end) parts.push(path.slice(cursor, end));
  return parts;
}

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
    throw new Error(providerState.message);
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
  const queryClient = useLodyQueryClient();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) ?? '__no_workspace__';
  const componentId = useId();

  const [query, setQuery] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // The dialog portal can attach after synchronous fallback results have arrived.
  const [listViewport, setListViewport] = useState<HTMLDivElement | null>(null);
  const searchGeneration = useRef(0);
  const providerKey = provider
    ? (readProviderInstanceId(provider) ?? `local-provider:${componentId}`)
    : 'none';
  const providerState = provider ? provider.getState() : null;
  const searchQueryKey = useMemo(
    () =>
      [
        ...machineRpcKeys.workspace(workspaceId),
        'session-file-quick-open',
        providerKey,
        providerState?.ready ?? false,
        providerState?.sourceState ?? 'none',
        query,
      ] as const,
    [providerKey, providerState?.ready, providerState?.sourceState, query, workspaceId]
  );

  const searchQuery = useQuery<SessionFileQuickOpenItem[]>(
    {
      queryKey: searchQueryKey,
      enabled: open && Boolean(provider),
      staleTime: 0,
      queryFn: () => loadSessionFileQuickOpenItems({ provider, fallbackPaths, query }),
    },
    queryClient
  );

  useEffect(() => {
    if (!open) {
      setQuery('');
    }
  }, [open]);

  useEffect(() => {
    searchGeneration.current++;
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [open, provider, query]);

  const fallbackItems = useMemo(
    () =>
      open && !provider && providerPending !== true
        ? filterSessionFileQuickOpenFallbackPaths(fallbackPaths, query)
        : EMPTY_QUICK_OPEN_ITEMS,
    [fallbackPaths, open, provider, providerPending, query]
  );

  const isConnecting = open && providerPending === true && !provider;
  const loading = isConnecting || (open && Boolean(provider) && searchQuery.isPending);
  let message: string | null = null;
  if (isConnecting) {
    message =
      providerMessage ?? t('sessions.codeSession.connecting', 'Connecting to code session…');
  } else if (loadMoreError) {
    message = loadMoreError;
  } else if (open && provider && searchQuery.isError) {
    message =
      searchQuery.error instanceof Error && searchQuery.error.message
        ? searchQuery.error.message
        : t('sessions.fileQuickOpen.failed', 'Failed to search files.');
  }
  const items =
    !open || isConnecting || loadMoreError
      ? EMPTY_QUICK_OPEN_ITEMS
      : provider
        ? (searchQuery.data ?? EMPTY_QUICK_OPEN_ITEMS)
        : fallbackItems;

  const trimmedQuery = query.trim();
  const pattern = useMemo(
    () =>
      trimmedQuery ? new RegExp(trimmedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu') : null,
    [trimmedQuery]
  );
  const clearLabel = t('sessions.fileQuickOpen.clear', 'Clear search');
  const clearSearch = () => {
    setQuery('');
    inputRef.current?.focus();
  };
  const noMatches = !loading && !message && trimmedQuery.length > 0 && items.length === 0;
  const emptyLabel = useMemo(() => {
    if (loading) {
      return message ?? t('sessions.fileQuickOpen.loading', 'Loading files…');
    }
    if (message) {
      return message;
    }
    if (noMatches) {
      return t('sessions.fileQuickOpen.noMatches', 'No files matching “{{query}}”', {
        query: trimmedQuery,
      });
    }
    if (!provider && fallbackPaths.length === 0) {
      return t('sessions.fileQuickOpen.noIndex', 'No file index is available yet.');
    }
    return t('sessions.fileQuickOpen.empty', 'No matching files.');
  }, [fallbackPaths.length, loading, message, noMatches, provider, t, trimmedQuery]);

  const searchPaging = provider?.getSearchPagingState?.(query) ?? null;
  const handleLoadMoreSearch = useCallback(() => {
    if (!provider?.loadMoreSearchFiles || loadingMore) return;
    const generation = searchGeneration.current;
    const targetQueryKey = searchQueryKey;
    setLoadingMore(true);
    setLoadMoreError(null);
    void provider
      .loadMoreSearchFiles(query)
      .then((entries) => {
        if (generation !== searchGeneration.current) return;
        queryClient.setQueryData(
          targetQueryKey,
          mapSessionFileProviderEntriesToQuickOpenItems(entries)
        );
      })
      .catch((error: unknown) => {
        if (generation !== searchGeneration.current) return;
        setLoadMoreError(
          error instanceof Error && error.message
            ? error.message
            : t('sessions.fileQuickOpen.failed', 'Failed to search files.')
        );
      })
      .finally(() => {
        if (generation === searchGeneration.current) {
          setLoadingMore(false);
        }
      });
  }, [loadingMore, provider, query, queryClient, searchQueryKey, t]);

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
    enabled: open && shouldVirtualizeItems,
    count: items.length,
    getScrollElement: () => listViewport,
    estimateSize: () => QUICK_OPEN_ROW_ESTIMATE_PX,
    getItemKey: getVirtualItemKey,
    overscan: QUICK_OPEN_OVERSCAN,
    useAnimationFrameWithResizeObserver: true,
  });
  const virtualItems = rowVirtualizer.getVirtualItems();

  useEffect(() => {
    if (open && listViewport) listViewport.scrollTop = 0;
  }, [listViewport, open, provider, query]);

  const renderItem = (item: SessionFileQuickOpenItem, start?: number) => {
    const path = item.path.replace(/\\/g, '/');
    const slash = path.lastIndexOf('/');
    return (
      <CommandItem
        key={item.fileId ?? item.path}
        value={item.path}
        onSelect={() => handleSelect(item.path)}
        xstyle={[styles.item, start !== undefined && styles.virtualItem]}
        style={start === undefined ? undefined : { transform: `translateY(${start}px)` }}
      >
        <FileIcon filePath={item.path} {...stylex.props(styles.icon)} />
        <div {...stylex.props(styles.fileDetails)}>
          <div {...stylex.props(styles.truncate, styles.basename)}>
            {highlightPath(path, pattern, slash + 1, path.length)}
          </div>
          {slash > 0 ? (
            <div {...stylex.props(styles.truncate, styles.path)}>
              {highlightPath(path, pattern, 0, slash)}
            </div>
          ) : null}
        </div>
        {item.readonly ? (
          <span {...stylex.props(styles.readOnly)}>
            {t('sessions.fileQuickOpen.readOnly', 'Read-only')}
          </span>
        ) : null}
      </CommandItem>
    );
  };

  const title = t('sessions.fileQuickOpen.title', 'Quick open file');
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        closeButton={false}
        noAnimation
        padding="none"
        gap="none"
        width="min(640px, calc(100vw - 32px))"
        initialFocus={inputRef}
        xstyle={styles.dialog}
        style={PANEL_STYLE}
        backdropStyle={BACKDROP_STYLE}
        onKeyDownCapture={(event) => {
          if (event.key !== 'Escape' || isImeComposingNativeKeyboardEvent(event.nativeEvent))
            return;
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(false);
        }}
      >
        <Dialog.Title visuallyHidden>{title}</Dialog.Title>
        <Dialog.Description visuallyHidden>
          {t('sessions.fileQuickOpen.description', 'Search indexed files and open one.')}
        </Dialog.Description>
        <Command shouldFilter={false} label={title} xstyle={styles.command}>
          <div {...stylex.props(styles.field)}>
            <Search aria-hidden="true" {...stylex.props(styles.icon)} />
            <CommandPrimitive.Input
              ref={inputRef}
              value={query}
              onValueChange={setQuery}
              placeholder={t('sessions.fileQuickOpen.placeholder', 'Search files…')}
              {...stylex.props(styles.input)}
            />
            {query.length > 0 ? (
              <Button
                type="button"
                size="mini"
                variant="ghost"
                icon
                aria-label={clearLabel}
                onKeyDown={(event) => {
                  // Keep cmdk from opening the selected file when activating this button.
                  if (event.key === 'Enter') event.stopPropagation();
                }}
                onClick={clearSearch}
              >
                <X aria-hidden="true" />
              </Button>
            ) : null}
          </div>
          <CommandList
            containerXstyle={styles.listCap}
            viewportXstyle={styles.listCap}
            viewportRef={setListViewport}
            label={title}
          >
            {items.length > 0 ? (
              <div {...stylex.props(styles.results)}>
                {shouldVirtualizeItems ? (
                  <div
                    {...stylex.props(styles.virtualContainer)}
                    style={{ height: rowVirtualizer.getTotalSize() }}
                  >
                    {virtualItems.map(({ index, start }) => {
                      const item = items[index];
                      return item ? renderItem(item, start) : null;
                    })}
                  </div>
                ) : (
                  items.map((item) => renderItem(item))
                )}
              </div>
            ) : null}
          </CommandList>
        </Command>
        {items.length === 0 ? (
          <div {...stylex.props(styles.empty)}>
            {loading ? <Spinner size="small" label={null} /> : null}
            <span role="status">{emptyLabel}</span>
            {noMatches ? (
              <Button type="button" size="mini" variant="secondary" onClick={clearSearch}>
                {clearLabel}
              </Button>
            ) : null}
          </div>
        ) : null}
        <footer {...stylex.props(styles.footer)}>
          <span {...stylex.props(styles.hints)}>
            <span {...stylex.props(styles.key)}>↑↓</span>
            {t('commands.palette.hintNavigate', 'Navigate')}
            <span aria-hidden="true">·</span>
            <span {...stylex.props(styles.key)}>↵</span>
            {t('common.open', 'Open')}
            <span aria-hidden="true">·</span>
            <span {...stylex.props(styles.key)}>{t('sessions.fileQuickOpen.escape', 'Esc')}</span>
            {t('common.close', 'Close')}
          </span>
          <div {...stylex.props(styles.end)}>
            {searchPaging?.hasMore && !loading ? (
              <Button
                type="button"
                variant="secondary"
                size="mini"
                disabled={loadingMore || searchPaging.loadingMore}
                onClick={handleLoadMoreSearch}
              >
                {loadingMore || searchPaging.loadingMore
                  ? t('common.loading', 'Loading…')
                  : t('sessions.fileQuickOpen.loadMore', 'Load more')}
              </Button>
            ) : !loading && !message ? (
              <span role={items.length > 0 ? 'status' : undefined}>
                {t('sessions.fileProvider.fileCount', '{{count}} files', { count: items.length })}
              </span>
            ) : null}
          </div>
        </footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
