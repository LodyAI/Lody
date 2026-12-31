'use client';

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { AlertCircle, ArrowRight, ChevronDown, FileDiff, ExternalLink, Search } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import type { GitHubPullRequestCommit, GitHubPullRequestFile } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, focus, radius, space } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { DiffViewer } from '@/ui/diff-viewer/diff-viewer';
import type { GitHubPrDiffState, GitHubPrFileContent } from '@/hooks/use-github-pr-diff';
import { sumPrFileStats, type PrCommitSelection } from '@/lib/github-pr-diff';

const FOCUS_RING = `0 0 0 ${focus.ringWidth} ${colors.accent}`;
const MAX_CONCURRENT_FILES = 4;
const EMPTY_OPEN_PATHS: ReadonlySet<string> = new Set();

function commitSelectionKey(selection: PrCommitSelection): string {
  switch (selection.type) {
    case 'all':
      return 'all';
    case 'commit':
      return `commit:${selection.sha}`;
    case 'range':
      return `range:${selection.startSha}:${selection.endSha}`;
  }
}

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', gap: space[3], minWidth: 0 },
  toolbar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[2],
  },
  commitSelect: {
    flex: { default: '0 1 18rem', '@container pr-tab (width < 33rem)': '1 1 100%' },
    minWidth: 0,
  },
  rangeGroup: {
    display: 'flex',
    flex: '1 1 100%',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    padding: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 4%)`,
  },
  rangeFields: {
    display: 'flex',
    flexDirection: { default: 'row', '@container pr-tab (width < 420px)': 'column' },
    flex: '1 1 24rem',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  rangeField: {
    display: 'flex',
    flex: { default: '1 1 0', '@container pr-tab (width < 420px)': '0 0 auto' },
    width: { default: null, '@container pr-tab (width < 420px)': '100%' },
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  rangeFieldLabel: {
    flexShrink: 0,
    color: colors.secondaryLabel,
    fontSize: '0.8em',
    fontWeight: 500,
  },
  rangeSelect: { flex: '1 1 0', minWidth: 0, maxWidth: '100%' },
  rangeArrow: {
    display: { default: 'block', '@container pr-tab (width < 420px)': 'none' },
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  filter: { flex: '1 1 12rem', minWidth: 0 },
  stats: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: '0.85em',
    fontVariantNumeric: 'tabular-nums',
  },
  additions: { color: 'hsl(var(--github-open))', fontVariantNumeric: 'tabular-nums' },
  deletions: { color: 'hsl(var(--github-closed))', fontVariantNumeric: 'tabular-nums' },
  muted: { color: colors.secondaryLabel },
  notice: {
    display: 'flex',
    alignItems: 'center',
    overflowWrap: 'anywhere',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    color: colors.secondaryLabel,
    fontSize: '0.9em',
  },
  noticeText: { flex: 1, minWidth: 0 },
  danger: { backgroundColor: `color-mix(in oklab, transparent, ${colors.destructive} 10%)` },
  dangerIcon: { flexShrink: 0, color: colors.destructive },
  files: { display: 'flex', flexDirection: 'column', gap: space[3] },
  file: {
    overflow: 'hidden',
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    borderRadius: radius.large,
    cornerShape: corner.shape,
  },
  fileHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    transitionProperty: 'background-color',
    transitionDuration: '120ms',
  },
  fileToggle: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flex: 1,
    minHeight: '36px',
    paddingInline: space[3],
    paddingBlock: space[1],
    borderWidth: 0,
    backgroundColor: 'transparent',
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': `inset ${FOCUS_RING}` },
    fontFamily: 'inherit',
    fontSize: '0.875em',
    color: colors.label,
    textAlign: 'start',
    cursor: 'pointer',
  },
  chevron: {
    flexShrink: 0,
    transitionProperty: 'transform',
    transitionDuration: '150ms',
  },
  chevronOpen: { transform: 'rotate(180deg)' },
  fileName: {
    display: 'flex',
    minWidth: 0,
    flex: 1,
    fontFamily: 'var(--font-mono)',
  },
  truncate: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  directory: { color: colors.secondaryLabel },
  basename: { flexShrink: 0, maxWidth: '100%', color: colors.label, fontWeight: 500 },
  status: { maxWidth: '30%', color: colors.tertiaryLabel, fontSize: '0.8em' },
  added: { color: colors.success },
  removed: { color: colors.destructive },
  renamed: { color: colors.accent },
  diff: { borderTop: `1px solid ${colors.separator}` },
  unavailable: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    padding: space[3],
    color: colors.secondaryLabel,
    fontSize: '0.85em',
  },
  external: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '24px',
    height: '24px',
    marginInlineEnd: space[2],
    borderRadius: radius.small,
    cornerShape: corner.round,
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': FOCUS_RING },
  },
});

function commitLabel(commit: GitHubPullRequestCommit): string {
  return `${commit.message} (${commit.sha.slice(0, 7)})`;
}

function unavailableLabel(
  content: Extract<GitHubPrFileContent, { status: 'unavailable' }>,
  t: (key: string, fallback: string) => string
) {
  switch (content.reason) {
    case 'large':
      return t('sessions.prTab.diffLargeFile', 'This file is too large to render here.');
    case 'missing':
      return t(
        'sessions.prTab.diffMissingFile',
        'The file is unavailable at one side of this selection.'
      );
    case 'binary':
      return t('sessions.prTab.diffBinaryFile', 'Binary files cannot be rendered as text.');
    default:
      return t('sessions.prTab.diffUnavailable', 'Diff content is unavailable.');
  }
}

export interface PrChangesViewProps {
  state: GitHubPrDiffState;
  commits: GitHubPullRequestCommit[];
  files: GitHubPullRequestFile[];
  selection: PrCommitSelection;
  onSelectionChange: (selection: PrCommitSelection) => void;
  contentByPath: ReadonlyMap<string, GitHubPrFileContent>;
  onLoadFile: (file: GitHubPullRequestFile) => Promise<void>;
  onRefresh: () => void;
  error: Error | null;
  historical: boolean;
}

export function PrChangesView({
  state,
  commits,
  files,
  selection,
  onSelectionChange,
  contentByPath,
  onLoadFile,
  onRefresh,
  error,
  historical,
}: PrChangesViewProps) {
  const { t } = useTranslation();
  const filterRef = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState('');
  const query = filter.trim();
  const [startSha, setStartSha] = useState(
    selection.type === 'range' ? selection.startSha : (commits[0]?.sha ?? '')
  );
  const [endSha, setEndSha] = useState(
    selection.type === 'range' ? selection.endSha : (commits.at(-1)?.sha ?? '')
  );
  const selectionKey = commitSelectionKey(selection);
  const [prevSelectionKey, setPrevSelectionKey] = useState(selectionKey);
  const [openPaths, setOpenPaths] = useState<ReadonlySet<string>>(EMPTY_OPEN_PATHS);
  if (prevSelectionKey !== selectionKey) {
    setPrevSelectionKey(selectionKey);
    setOpenPaths(EMPTY_OPEN_PATHS);
  }
  useEffect(() => {
    if (commits.length === 0) return;
    const firstSha = commits[0]!.sha;
    const lastSha = commits.at(-1)!.sha;
    setStartSha((current) =>
      commits.some((commit) => commit.sha === current) ? current : firstSha
    );
    setEndSha((current) => (commits.some((commit) => commit.sha === current) ? current : lastSha));
  }, [commits]);
  const stats = useMemo(() => (state === 'ready' ? sumPrFileStats(files) : null), [state, files]);
  const visibleFiles = useMemo(() => {
    const term = query.toLowerCase();
    return query
      ? files.filter(
          (file) =>
            file.path.toLowerCase().includes(term) ||
            file.previousPath?.toLowerCase().includes(term)
        )
      : files;
  }, [files, query]);
  const selectedValue =
    selection.type === 'all' ? 'all' : selection.type === 'commit' ? selection.sha : 'range';
  const renderCommit = (value: string | null) => {
    const commit = commits.find((item) => item.sha === value);
    return commit ? commitLabel(commit) : value;
  };
  const allOpen = visibleFiles.length > 0 && visibleFiles.every((file) => openPaths.has(file.path));
  const setExpanded = (targets: GitHubPullRequestFile[], expanded: boolean) => {
    setOpenPaths((current) => {
      const next = new Set(current);
      for (const file of targets) {
        if (expanded) next.add(file.path);
        else next.delete(file.path);
      }
      return next;
    });
  };

  // Expand all can expose hundreds of files. Refill slots only for rows still open and visible.
  useEffect(() => {
    if (state !== 'ready' || !openPaths.size) return;
    let slots = MAX_CONCURRENT_FILES;
    for (const content of contentByPath.values()) {
      if (content.status === 'loading') slots--;
    }
    for (const file of visibleFiles) {
      if (slots <= 0) break;
      if (!openPaths.has(file.path) || contentByPath.has(file.path)) continue;
      void onLoadFile(file);
      slots--;
    }
  }, [state, visibleFiles, openPaths, contentByPath, onLoadFile]);

  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(styles.toolbar)}>
        <Select.Root
          value={selectedValue}
          onValueChange={(value: string | null) => {
            if (!value || value === 'all') onSelectionChange({ type: 'all' });
            else if (value === 'range')
              onSelectionChange({
                type: 'range',
                startSha: startSha || commits[0]?.sha || '',
                endSha: endSha || commits.at(-1)?.sha || '',
              });
            else onSelectionChange({ type: 'commit', sha: value });
          }}
        >
          <Select.Trigger
            size="small"
            aria-label={t('sessions.prTab.commitSelection', 'Select commits')}
            xstyle={styles.commitSelect}
          >
            <Select.Value>
              {(value: string | null) => {
                if (!value || value === 'all') {
                  return t('sessions.prTab.allCommits', 'All commits');
                }
                if (value === 'range') {
                  return t('sessions.prTab.commitRangeValue', 'Commit range');
                }
                return renderCommit(value);
              }}
            </Select.Value>
          </Select.Trigger>
          <Select.Content>
            <Select.Item value="all">{t('sessions.prTab.allCommits', 'All commits')}</Select.Item>
            {commits.map((commit) => (
              <Select.Item key={commit.sha} value={commit.sha}>
                {commitLabel(commit)}
              </Select.Item>
            ))}
            <Select.Item value="range">
              {t('sessions.prTab.commitRange', 'Select a range')}
            </Select.Item>
          </Select.Content>
        </Select.Root>
        <div {...stylex.props(styles.filter)}>
          <Input
            ref={filterRef}
            size="small"
            value={filter}
            onChange={(event: ChangeEvent<HTMLInputElement>) => setFilter(event.target.value)}
            placeholder={t('sessions.prTab.filterFiles', 'Filter files…')}
            leading={<Search size={14} aria-hidden />}
            aria-label={t('sessions.prTab.filterFiles', 'Filter files')}
          />
        </div>
        {stats && (
          <span {...stylex.props(styles.stats)}>
            <span {...stylex.props(styles.additions)}>+{stats.additions}</span>
            <span {...stylex.props(styles.deletions)}>−{stats.deletions}</span>
            <span {...stylex.props(styles.muted)}>
              {query
                ? t('sessions.prTab.filteredFiles', '{{visible}} of {{total}} files', {
                    visible: visibleFiles.length,
                    total: files.length,
                    count: files.length,
                  })
                : t('sessions.fileProvider.fileCount', '{{count}} files', { count: files.length })}
            </span>
          </span>
        )}
        {visibleFiles.length > 0 && (
          <Button
            type="button"
            size="mini"
            variant="ghost"
            onClick={() => setExpanded(visibleFiles, !allOpen)}
          >
            {allOpen
              ? t('sessions.prTab.collapseAll', 'Collapse all')
              : t('sessions.prTab.expandAll', 'Expand all')}
          </Button>
        )}
        {selection.type === 'range' && (
          <div {...stylex.props(styles.rangeGroup)}>
            <div {...stylex.props(styles.rangeFields)}>
              <div {...stylex.props(styles.rangeField)}>
                <span {...stylex.props(styles.rangeFieldLabel)}>
                  {t('sessions.prTab.rangeFrom', 'From')}
                </span>
                <Select.Root
                  value={startSha}
                  onValueChange={(value: string | null) => {
                    if (value) {
                      setStartSha(value);
                      onSelectionChange({ type: 'range', startSha: value, endSha });
                    }
                  }}
                >
                  <Select.Trigger
                    size="small"
                    aria-label={t('sessions.prTab.rangeStart', 'Range start')}
                    xstyle={styles.rangeSelect}
                  >
                    <Select.Value>{renderCommit}</Select.Value>
                  </Select.Trigger>
                  <Select.Content>
                    {commits
                      .filter(
                        (commit) =>
                          commits.indexOf(commit) <=
                          commits.findIndex((item) => item.sha === endSha)
                      )
                      .map((commit) => (
                        <Select.Item key={commit.sha} value={commit.sha}>
                          {commitLabel(commit)}
                        </Select.Item>
                      ))}
                  </Select.Content>
                </Select.Root>
              </div>
              <ArrowRight size={16} aria-hidden {...stylex.props(styles.rangeArrow)} />
              <div {...stylex.props(styles.rangeField)}>
                <span {...stylex.props(styles.rangeFieldLabel)}>
                  {t('sessions.prTab.rangeTo', 'To')}
                </span>
                <Select.Root
                  value={endSha}
                  onValueChange={(value: string | null) => {
                    if (value) {
                      setEndSha(value);
                      onSelectionChange({ type: 'range', startSha, endSha: value });
                    }
                  }}
                >
                  <Select.Trigger
                    size="small"
                    aria-label={t('sessions.prTab.rangeEnd', 'Range end')}
                    xstyle={styles.rangeSelect}
                  >
                    <Select.Value>{renderCommit}</Select.Value>
                  </Select.Trigger>
                  <Select.Content>
                    {commits
                      .filter(
                        (commit) =>
                          commits.indexOf(commit) >=
                          commits.findIndex((item) => item.sha === startSha)
                      )
                      .map((commit) => (
                        <Select.Item key={commit.sha} value={commit.sha}>
                          {commitLabel(commit)}
                        </Select.Item>
                      ))}
                  </Select.Content>
                </Select.Root>
              </div>
            </div>
          </div>
        )}
      </div>

      {historical && (
        <div {...stylex.props(styles.notice)}>
          <FileDiff size={16} aria-hidden />
          <span>
            {t(
              'sessions.prTab.historicalReadOnly',
              'Viewing a historical commit selection. Historical selections are read-only.'
            )}
          </span>
        </div>
      )}
      {state === 'loading' && (
        <div role="status" {...stylex.props(styles.notice)}>
          <Spinner size="small" label={null} />
          {t('sessions.prTab.loadingChanges', 'Loading changed files…')}
        </div>
      )}
      {state === 'error' && (
        <div role="alert" {...stylex.props(styles.notice, styles.danger)}>
          <AlertCircle size={16} aria-hidden {...stylex.props(styles.dangerIcon)} />
          <span {...stylex.props(styles.noticeText)}>
            {error?.message ?? t('sessions.prTab.changesError', 'Failed to load changes.')}
          </span>
          <Button type="button" size="mini" variant="secondary" onClick={onRefresh}>
            {t('sessions.prTab.retry', 'Retry')}
          </Button>
        </div>
      )}
      {state === 'ready' && visibleFiles.length === 0 && (
        <div {...stylex.props(styles.notice)}>
          {query ? (
            <>
              <span {...stylex.props(styles.noticeText)}>
                {t('sessions.prTab.noMatchingFiles', 'No files match “{{query}}”.', { query })}
              </span>
              <Button
                type="button"
                size="mini"
                variant="secondary"
                onClick={() => {
                  setFilter('');
                  filterRef.current?.focus();
                }}
              >
                {t('sessions.prTab.clearFilter', 'Clear filter')}
              </Button>
            </>
          ) : (
            t('sessions.prTab.noChanges', 'No files changed in this selection.')
          )}
        </div>
      )}
      <div {...stylex.props(styles.files)}>
        {visibleFiles.map((file) => {
          const open = openPaths.has(file.path);
          const basenameStart = file.path.lastIndexOf('/') + 1;
          const status =
            file.status === 'renamed' && file.previousPath
              ? t('sessions.prTab.fileRenamed', 'renamed from {{path}}', {
                  path: file.previousPath,
                })
              : t(`sessions.prTab.fileStatus.${file.status}`, file.status);
          const content = contentByPath.get(file.path);
          return (
            <section key={`${file.path}:${file.sha ?? ''}`} {...stylex.props(styles.file)}>
              <div {...stylex.props(styles.fileHeader)}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setExpanded([file], !open)}
                  {...stylex.props(styles.fileToggle)}
                >
                  <ChevronDown
                    size={16}
                    aria-hidden
                    {...stylex.props(styles.chevron, open && styles.chevronOpen)}
                  />
                  <span {...stylex.props(styles.fileName)} title={file.path}>
                    {basenameStart > 0 && (
                      <span {...stylex.props(styles.truncate, styles.directory)}>
                        {file.path.slice(0, basenameStart)}
                      </span>
                    )}
                    <span {...stylex.props(styles.truncate, styles.basename)}>
                      {file.path.slice(basenameStart)}
                    </span>
                  </span>
                  <span
                    title={status}
                    {...stylex.props(
                      styles.truncate,
                      styles.status,
                      file.status === 'added' && styles.added,
                      file.status === 'removed' && styles.removed,
                      file.status === 'renamed' && styles.renamed
                    )}
                  >
                    {status}
                  </span>
                  <span {...stylex.props(styles.additions)}>+{file.additions}</span>
                  <span {...stylex.props(styles.deletions)}>−{file.deletions}</span>
                </button>
                {file.blobUrl && (
                  <a
                    href={file.blobUrl}
                    target="_blank"
                    rel="noreferrer"
                    {...stylex.props(styles.external)}
                    aria-label={t('sessions.prTab.openFileOnGitHub', 'Open file on GitHub')}
                    title={t('sessions.prTab.openFileOnGitHub', 'Open file on GitHub')}
                  >
                    <ExternalLink size={14} aria-hidden />
                  </a>
                )}
              </div>
              {open && (
                <div {...stylex.props(styles.diff)}>
                  {!content || content.status === 'loading' ? (
                    <div role="status" {...stylex.props(styles.unavailable)}>
                      <Spinner size="small" label={null} />
                      {t('sessions.prTab.loadingFile', 'Loading file…')}
                    </div>
                  ) : content.status === 'unavailable' ? (
                    <div {...stylex.props(styles.unavailable)}>{unavailableLabel(content, t)}</div>
                  ) : (
                    <DiffViewer
                      path={file.path}
                      oldText={content.oldText}
                      newText={content.newText}
                      showHeader={false}
                      diffStyle="unified"
                      cachePrerenderedHtml={false}
                    />
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
