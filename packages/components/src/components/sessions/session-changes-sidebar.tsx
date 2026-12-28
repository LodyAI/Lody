import * as AccordionPrimitive from '@radix-ui/react-accordion';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { useId, useMemo, useState, type ComponentType, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import type { FileTreeItem } from '@lody/shared';
import {
  useFileIconFactory,
  createFolderIconComponent,
  DefaultFileIcon,
  DefaultFolderIcon,
  FileIcon,
} from '@/components/icons/file-icons';
import { TreeView, type TreeDataItem, type TreeRenderItemParams } from '@/components/tree-view';
import { getBasename } from '@/lib';
import { buildFileTreeFromPaths } from '@/lib/file-tree';
import {
  FILE_CHANGE_CATEGORY_ORDER,
  groupFileChangesByCategory,
  type FileChangeCategory,
} from '@/lib/file-change-category';
import { ScrollArea } from '@lody/ui/scroll-area';
import type { SessionDiffChangeEntry } from './session-diff-summary';
import { FocusScope, useListKeyboardNavigation } from '@/ui/focus-scope';

export type ChangesViewMode = 'files' | 'types';

type DisplayChangeEntry = SessionDiffChangeEntry & {
  add: number;
  del: number;
  statsUnavailable: boolean;
};

const accordionDown = stylex.keyframes({
  from: { height: 0 },
  to: {
    height:
      'var(--radix-accordion-content-height, var(--bits-accordion-content-height, var(--reka-accordion-content-height, var(--kb-accordion-content-height, var(--ngp-accordion-content-height, auto)))))',
  },
});
const accordionUp = stylex.keyframes({
  from: {
    height:
      'var(--radix-accordion-content-height, var(--bits-accordion-content-height, var(--reka-accordion-content-height, var(--kb-accordion-content-height, var(--ngp-accordion-content-height, auto)))))',
  },
  to: { height: 0 },
});
const accordionTriggerMarker = stylex.defaultMarker();

export type SessionChangesSidebarProps = {
  mobile?: boolean;
  ready: boolean;
  synced: boolean;
  unavailableMessage?: string;
  changeEntries: SessionDiffChangeEntry[];
  changeFilePaths: string[];
  initialViewMode?: ChangesViewMode;
  onOpenChangesDiff: (focusFilePath: string, filePaths: string[]) => void;
  hasMoreChanges?: boolean;
  loadingMoreChanges?: boolean;
  incompleteChanges?: boolean;
  onLoadMoreChanges?: () => void;
  onRefreshChanges?: () => void;
};

const styles = stylex.create({
  tree: { padding: 0 },
  mobileHeader: { height: 'auto', minHeight: '52px', flexWrap: 'wrap', paddingBlock: space[2] },
  mobileTotals: { gap: space[2], fontSize: '12px' },
  mobileMuted: { color: 'hsl(var(--muted-foreground))', fontSize: '12px' },
  mobileSwitch: { height: '36px', padding: '1px' },
  mobileSegment: { height: 'auto', minHeight: '32px', paddingInline: space[3], fontSize: '13px' },
  mobileRefresh: { width: '36px', height: '36px' },
  mobileCategory: { height: 'auto', minHeight: '44px', paddingInline: space[2] },
  mobileRow: { minHeight: '48px' },
  mobileEntry: { paddingBlock: space[2] },
  mobileStats: { minWidth: 0, fontSize: '12px' },
  mobileGroupStats: { marginInlineStart: 'auto' },
  scope: { display: 'flex', height: '100%', flexDirection: 'column' },
  header: {
    display: 'flex',
    height: '40px',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[2],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'color-mix(in oklab, hsl(var(--border)) 60%, transparent)',
    paddingInline: space[3],
  },
  heading: {
    color: 'hsl(var(--muted-foreground))',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
  },
  totals: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[1],
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
  },
  subdued: { color: 'color-mix(in oklab, hsl(var(--muted-foreground)) 70%, transparent)' },
  viewSwitch: {
    display: 'inline-flex',
    height: '24px',
    alignItems: 'center',
    marginInlineStart: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, hsl(var(--border)) 60%, transparent)',
    borderRadius: 'var(--radius-md)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--muted)) 40%, transparent)',
    padding: '2px',
    fontSize: text.captionSize,
  },
  scrollContent: { minHeight: 0, flex: '1 1 0%' },
  fileTreePadding: { paddingBlock: space[1], paddingInline: space[1] },
  categoryList: {
    display: 'flex',
    flexDirection: 'column',
    paddingBlock: space[2],
    paddingInline: space[1.5],
  },
  categoryHeader: { display: 'flex' },
  categoryTrigger: {
    display: 'flex',
    width: '100%',
    height: '24px',
    alignItems: 'center',
    gap: space[1.5],
    borderRadius: 'var(--radius-md)',
    paddingInline: space[1],
    textAlign: 'left',
    backgroundColor: {
      default: null,
      ':hover': 'color-mix(in oklab, hsl(var(--hover)) 60%, transparent)',
    },
    outline: {
      default: null,
      ':focus-visible': 'none',
    },
    boxShadow: {
      default: null,
      ':focus-visible': '0 0 0 1px hsl(var(--ring))',
    },
  },
  categoryIcon: {
    width: '12px',
    height: '12px',
    flexShrink: 0,
    color: 'color-mix(in oklab, hsl(var(--muted-foreground)) 70%, transparent)',
    transitionProperty: 'transform',
    transitionDuration: '150ms',
    transform: {
      default: 'rotate(0deg)',
      [stylex.when.ancestor('[data-state="open"]')]: 'rotate(90deg)',
    },
  },
  categoryLabel: {
    color: 'hsl(var(--muted-foreground))',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
  },
  categoryCount: {
    color: 'color-mix(in oklab, hsl(var(--muted-foreground)) 60%, transparent)',
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
  },
  categoryContent: {
    overflow: 'hidden',
    animationName: {
      default: 'none',
      '[data-state="open"]': accordionDown,
      '[data-state="closed"]': accordionUp,
    },
    animationDuration: {
      default: '.2s',
      '[data-state="open"]': '.2s',
      '[data-state="closed"]': '.2s',
    },
    animationTimingFunction: {
      default: 'ease-out',
      '[data-state="open"]': 'ease-out',
      '[data-state="closed"]': 'ease-out',
    },
    animationDelay: '0s',
    animationIterationCount: '1',
    animationDirection: 'normal',
    animationFillMode: 'none',
  },
  categoryRows: {
    display: 'flex',
    flexDirection: 'column',
    marginTop: '2px',
    paddingBottom: space[2],
  },
  fileRow: {
    display: 'flex',
    width: '100%',
    minHeight: '36px',
    alignItems: 'center',
    gap: space[1.5],
    borderRadius: 'var(--radius-md)',
    paddingBlock: space[1],
    paddingInline: space[2],
    color: {
      default: 'color-mix(in oklab, hsl(var(--foreground)) 90%, transparent)',
      ':hover': 'hsl(var(--hover-foreground))',
    },
    textAlign: 'left',
    backgroundColor: {
      default: null,
      ':hover': 'hsl(var(--hover))',
    },
    outline: {
      default: null,
      ':focus-visible': 'none',
    },
    boxShadow: {
      default: null,
      ':focus-visible': '0 0 0 1px hsl(var(--ring))',
    },
  },
  fileIcon: { width: '16px', height: '16px', flexShrink: 0 },
  fileNameStack: {
    display: 'flex',
    minWidth: 0,
    flex: '1 1 0%',
    flexDirection: 'column',
    justifyContent: 'center',
    lineHeight: 1.4,
  },
  fileName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  parentPath: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'color-mix(in oklab, hsl(var(--muted-foreground)) 70%, transparent)',
    fontSize: text.captionSize,
  },
  treeIcon: { width: '16px', height: '16px', flexShrink: 0, marginInlineEnd: space[1.5] },
  treeName: {
    minWidth: 0,
    flex: '1 1 0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  treeLeafName: { color: 'color-mix(in oklab, hsl(var(--foreground)) 90%, transparent)' },
  treeDirectoryName: { color: 'hsl(var(--foreground))' },
  stats: {
    display: 'inline-block',
    minWidth: '2.25rem',
    textAlign: 'right',
    fontVariantNumeric: 'tabular-nums',
  },
  aggregateStats: {
    display: 'inline-block',
    minWidth: '4.75rem',
    color: 'hsl(var(--muted-foreground))',
    textAlign: 'right',
  },
  rowTrailing: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'baseline',
    gap: space[1],
    marginInlineStart: space[1],
    fontSize: text.captionSize,
  },
  added: { color: 'hsl(var(--github-addition))' },
  deleted: { color: 'hsl(var(--github-deletion))' },
  segmentButton: {
    height: '20px',
    borderRadius: 'var(--radius-sm)',
    paddingInline: space[2],
    fontSize: text.captionSize,
    fontWeight: 500,
    transitionProperty: 'color, background-color',
    transitionDuration: '150ms',
  },
  segmentActive: {
    backgroundColor: 'hsl(var(--background))',
    color: 'hsl(var(--foreground))',
    boxShadow: '0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)',
  },
  segmentInactive: {
    color: {
      default: 'hsl(var(--muted-foreground))',
      ':hover': 'hsl(var(--foreground))',
    },
  },
  emptyState: {
    display: 'flex',
    height: '100%',
    minHeight: '120px',
    alignItems: 'center',
    justifyContent: 'center',
    paddingBlock: space[6],
    paddingInline: space[4],
    color: 'hsl(var(--muted-foreground))',
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    textAlign: 'center',
    textWrap: 'balance',
  },
  refreshButton: {
    display: 'inline-flex',
    width: '22px',
    height: '22px',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 'var(--radius-sm)',
    color: {
      default: 'hsl(var(--muted-foreground))',
      ':hover': 'hsl(var(--foreground))',
    },
    backgroundColor: {
      default: null,
      ':hover': 'hsl(var(--hover))',
    },
  },
  refreshIcon: { width: '12px', height: '12px' },
  pagingFooter: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[1.5],
    paddingBlock: space[2],
    paddingInline: space[3],
  },
  incompleteNote: {
    color: 'hsl(var(--muted-foreground))',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    textAlign: 'center',
    textWrap: 'pretty',
  },
});

function getParentPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const separatorIndex = normalized.lastIndexOf('/');
  return separatorIndex > 0 ? normalized.slice(0, separatorIndex) : '';
}

export function SessionChangesSidebar({
  mobile = false,
  ready,
  synced,
  unavailableMessage,
  changeEntries,
  changeFilePaths,
  initialViewMode = 'types',
  onOpenChangesDiff,
  hasMoreChanges = false,
  loadingMoreChanges = false,
  incompleteChanges = false,
  onLoadMoreChanges,
  onRefreshChanges,
}: SessionChangesSidebarProps) {
  const { t } = useTranslation();
  const scopeId = useId();
  useListKeyboardNavigation({ scopeId });
  const [viewMode, setViewMode] = useState<ChangesViewMode>(initialViewMode);
  const displayEntries = useMemo<DisplayChangeEntry[]>(
    () =>
      changeEntries.map((entry) => ({
        ...entry,
        add: entry.add ?? 0,
        del: entry.del ?? 0,
        statsUnavailable: entry.add === undefined || entry.del === undefined,
      })),
    [changeEntries]
  );

  const groups = useMemo(
    () => groupFileChangesByCategory(displayEntries).filter((g) => g.entries.length > 0),
    [displayEntries]
  );
  const changeEntryByPath = useMemo(
    () => new Map(displayEntries.map((entry) => [entry.filePath, entry])),
    [displayEntries]
  );
  const createFileIconComponent = useFileIconFactory();
  const fileTreeData = useMemo(() => {
    const tree = buildFileTreeFromPaths(displayEntries.map((entry) => entry.filePath));
    return changeFileTreeToTreeData(tree, createFileIconComponent, mobile, (filePath) =>
      onOpenChangesDiff(filePath, changeFilePaths)
    );
  }, [displayEntries, changeFilePaths, createFileIconComponent, mobile, onOpenChangesDiff]);

  const totals = useMemo(() => {
    let add = 0;
    let del = 0;
    let count = 0;
    let statsUnavailable = false;
    for (const group of groups) {
      add += group.add;
      del += group.del;
      count += group.entries.length;
      if (group.entries.some((entry) => entry.statsUnavailable)) {
        statsUnavailable = true;
      }
    }
    return { add, del, count, statsUnavailable };
  }, [groups]);

  const categoryLabel: Record<FileChangeCategory, string> = {
    code: t('sessions.changes.category.code', 'Code'),
    doc: t('sessions.changes.category.doc', 'Docs'),
    test: t('sessions.changes.category.test', 'Tests'),
    dev: t('sessions.changes.category.dev', 'Dev'),
  };
  const diffStatsUnavailableLabel = t(
    'sessions.changes.diffStatsUnavailable',
    'Diff stats unavailable'
  );

  const renderTreeItem = ({ item, isLeaf, isOpen }: TreeRenderItemParams) => {
    const entry = isLeaf ? changeEntryByPath.get(item.id) : undefined;
    const Icon = resolveTreeItemIcon(item, { isLeaf, isOpen });

    return (
      <>
        <Icon className={stylex.props(styles.treeIcon).className} />
        <span
          {...stylex.props(
            styles.treeName,
            isLeaf ? styles.treeLeafName : styles.treeDirectoryName
          )}
        >
          {item.name}
        </span>
        {isLeaf && entry ? (
          <ChangeStats
            mobile={mobile}
            position="file"
            add={entry.add}
            del={entry.del}
            statsUnavailableLabel={entry.statsUnavailable ? diffStatsUnavailableLabel : undefined}
          />
        ) : null}
      </>
    );
  };

  const renderEntryRow = (entry: DisplayChangeEntry) => {
    const parentPath = getParentPath(entry.filePath);
    return (
      <button
        key={entry.filePath}
        type="button"
        data-id={`change:${entry.filePath}`}
        data-scope-item="row"
        {...stylex.props(styles.fileRow, mobile && styles.mobileRow, mobile && styles.mobileEntry)}
        title={entry.filePath}
        onClick={() => onOpenChangesDiff(entry.filePath, changeFilePaths)}
      >
        <FileIcon filePath={entry.filePath} className={stylex.props(styles.fileIcon).className} />
        <span {...stylex.props(styles.fileNameStack)} title={entry.filePath}>
          <span {...stylex.props(styles.fileName)}>{getBasename(entry.filePath)}</span>
          {parentPath ? (
            <span {...stylex.props(styles.parentPath, mobile && styles.mobileMuted)}>
              {parentPath}/
            </span>
          ) : null}
        </span>
        <ChangeStats
          mobile={mobile}
          position="file"
          add={entry.add}
          del={entry.del}
          statsUnavailableLabel={entry.statsUnavailable ? diffStatsUnavailableLabel : undefined}
        />
      </button>
    );
  };

  const statusMessage: string | null = !ready
    ? t('sessions.changes.loading', 'Loading changes…')
    : unavailableMessage !== undefined
      ? unavailableMessage
      : !synced
        ? t('sessions.changes.syncing', 'Syncing changes…')
        : changeEntries.length === 0
          ? t('sessions.changes.empty', 'No changes yet.')
          : null;

  const renderBody = (): ReactNode => {
    if (statusMessage !== null) {
      return <EmptyState>{statusMessage}</EmptyState>;
    }
    if (viewMode === 'files') {
      return (
        <div {...stylex.props(styles.fileTreePadding)}>
          <TreeView
            data={fileTreeData}
            expandAll
            defaultNodeIcon={DefaultFolderIcon}
            defaultLeafIcon={DefaultFileIcon}
            renderItem={renderTreeItem}
            xstyle={styles.tree}
          />
        </div>
      );
    }
    return (
      <AccordionPrimitive.Root
        type="multiple"
        // Pre-open every category, including ones not currently in `groups`. As
        // entries stream in and new categories appear, they'll show up expanded
        // to mirror the original "always expanded" layout.
        defaultValue={[...FILE_CHANGE_CATEGORY_ORDER]}
        {...stylex.props(styles.categoryList)}
      >
        {groups.map((group) => (
          <AccordionPrimitive.Item key={group.category} value={group.category}>
            <AccordionPrimitive.Header {...stylex.props(styles.categoryHeader)}>
              <AccordionPrimitive.Trigger
                {...stylex.props(
                  styles.categoryTrigger,
                  mobile && styles.mobileCategory,
                  accordionTriggerMarker
                )}
              >
                <ChevronRight {...stylex.props(styles.categoryIcon)} />
                <span {...stylex.props(styles.categoryLabel, mobile && styles.mobileMuted)}>
                  {categoryLabel[group.category]}
                </span>
                <span {...stylex.props(styles.categoryCount, mobile && styles.mobileMuted)}>
                  {group.entries.length}
                </span>
                <ChangeStats
                  mobile={mobile}
                  position="group"
                  add={group.add}
                  del={group.del}
                  statsUnavailableLabel={
                    group.entries.some((entry) => entry.statsUnavailable)
                      ? diffStatsUnavailableLabel
                      : undefined
                  }
                />
              </AccordionPrimitive.Trigger>
            </AccordionPrimitive.Header>
            <AccordionPrimitive.Content {...stylex.props(styles.categoryContent)}>
              <ul {...stylex.props(styles.categoryRows)}>{group.entries.map(renderEntryRow)}</ul>
            </AccordionPrimitive.Content>
          </AccordionPrimitive.Item>
        ))}
      </AccordionPrimitive.Root>
    );
  };

  return (
    <FocusScope id={scopeId} {...stylex.props(styles.scope)}>
      <div {...stylex.props(styles.header, mobile && styles.mobileHeader)}>
        {!mobile && (
          <span {...stylex.props(styles.heading)}>{t('sessions.changes.title', 'Changes')}</span>
        )}
        {statusMessage === null && (
          <span {...stylex.props(styles.totals, mobile && styles.mobileTotals)}>
            <span {...stylex.props(styles.subdued, mobile && styles.mobileMuted)}>
              {hasMoreChanges
                ? `${totals.count}+`
                : mobile
                  ? t('sessions.fileProvider.fileCount', '{{count}} files', { count: totals.count })
                  : totals.count}
            </span>
            {!incompleteChanges ? (
              <ChangeStats
                mobile={mobile}
                add={totals.add}
                del={totals.del}
                statsUnavailableLabel={
                  totals.statsUnavailable ? diffStatsUnavailableLabel : undefined
                }
              />
            ) : null}
          </span>
        )}
        {onRefreshChanges ? (
          <button
            type="button"
            aria-label={t('common.refresh', 'Refresh')}
            title={t('common.refresh', 'Refresh')}
            onClick={onRefreshChanges}
            {...stylex.props(styles.refreshButton, mobile && styles.mobileRefresh)}
          >
            <RefreshCw {...stylex.props(styles.refreshIcon)} />
          </button>
        ) : null}
        <div {...stylex.props(styles.viewSwitch, mobile && styles.mobileSwitch)}>
          <SegmentButton
            mobile={mobile}
            active={viewMode === 'types'}
            onClick={() => setViewMode('types')}
          >
            {t('sessions.changes.view.types', 'Types')}
          </SegmentButton>
          <SegmentButton
            mobile={mobile}
            active={viewMode === 'files'}
            onClick={() => setViewMode('files')}
          >
            {t('sessions.changes.view.files', 'Files')}
          </SegmentButton>
        </div>
      </div>
      <ScrollArea className={stylex.props(styles.scrollContent).className}>
        {renderBody()}
        {statusMessage === null && (hasMoreChanges || incompleteChanges) ? (
          <div {...stylex.props(styles.pagingFooter)}>
            {hasMoreChanges && onLoadMoreChanges ? (
              <Button
                type="button"
                variant="secondary"
                size={mobile ? 'large' : 'small'}
                disabled={loadingMoreChanges}
                onClick={onLoadMoreChanges}
              >
                {loadingMoreChanges
                  ? t('common.loading', 'Loading…')
                  : t('localProjects.add.loadMore', 'Load more')}
              </Button>
            ) : null}
            {incompleteChanges && !hasMoreChanges ? (
              <span {...stylex.props(styles.incompleteNote)}>
                {t('sessions.worktree.files.truncated', 'Session file list was truncated.')}
              </span>
            ) : null}
          </div>
        ) : null}
      </ScrollArea>
    </FocusScope>
  );
}

function SegmentButton({
  mobile,
  active,
  onClick,
  children,
}: {
  mobile: boolean;
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      {...stylex.props(
        styles.segmentButton,
        mobile && styles.mobileSegment,
        active ? styles.segmentActive : styles.segmentInactive
      )}
    >
      {children}
    </button>
  );
}

function ChangeStats({
  add,
  del,
  mobile,
  position = 'total',
  statsUnavailableLabel,
}: {
  add: number;
  del: number;
  mobile: boolean;
  position?: 'file' | 'group' | 'total';
  statsUnavailableLabel?: string;
}) {
  if (!statsUnavailableLabel && add === 0 && del === 0) return null;
  const stats = statsUnavailableLabel ? (
    <span
      {...stylex.props(styles.aggregateStats, mobile && styles.mobileStats)}
      title={statsUnavailableLabel}
    >
      --
    </span>
  ) : (
    <>
      {add > 0 && (
        <span {...stylex.props(styles.stats, mobile && styles.mobileStats, styles.added)}>
          +{add}
        </span>
      )}
      {del > 0 && (
        <span {...stylex.props(styles.stats, mobile && styles.mobileStats, styles.deleted)}>
          −{del}
        </span>
      )}
    </>
  );
  if (position === 'total' || (position === 'group' && !mobile)) return stats;
  return (
    <span {...stylex.props(styles.rowTrailing, position === 'group' && styles.mobileGroupStats)}>
      {stats}
    </span>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return <div {...stylex.props(styles.emptyState)}>{children}</div>;
}

const changeFileTreeToTreeData = (
  items: FileTreeItem[],
  createFileIconComponent: ReturnType<typeof useFileIconFactory>,
  mobile: boolean,
  onFileOpen: (filePath: string) => void
): TreeDataItem[] => {
  const walk = (item: FileTreeItem): TreeDataItem => {
    const row = {
      id: item.path,
      name: getBasename(item.path),
      xstyle: mobile ? styles.mobileRow : undefined,
    };
    if (item.type === 'directory') {
      const FolderIcon = createFolderIconComponent(item.path);
      return {
        ...row,
        icon: FolderIcon,
        openIcon: FolderIcon,
        children: (item.children ?? []).map(walk),
      };
    }

    const FileIconComponent = createFileIconComponent(item.path);
    return {
      ...row,
      icon: FileIconComponent,
      onClick: () => onFileOpen(item.path),
    };
  };

  return items.map(walk);
};

const resolveTreeItemIcon = (
  item: TreeDataItem,
  state: { isLeaf: boolean; isOpen?: boolean }
): ComponentType<{ className?: string }> => {
  if (state.isLeaf) {
    return item.icon ?? DefaultFileIcon;
  }
  if (state.isOpen) {
    return item.openIcon ?? item.icon ?? DefaultFolderIcon;
  }
  return item.icon ?? DefaultFolderIcon;
};
