import { useEffect, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { VList } from 'virtua';
import type { PagedFileSource } from '@/lib/paged-file-source';
import { Pagination } from '@lody/ui/pagination';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { AlertCircle } from 'lucide-react';
import { formatFileSize } from '@/lib/session-file-presentation';

const styles = stylex.create({
  root: {
    display: 'flex',
    height: '100%',
    minHeight: 0,
    flexDirection: 'column',
    backgroundColor: colors.background,
  },
  toolbar: {
    display: 'flex',
    flexWrap: 'wrap',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[2],
    minHeight: '38px',
    paddingBlock: space[1],
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.background,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  size: { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: space[1],
    marginInlineStart: 'auto',
  },
  notice: {
    display: 'flex',
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    padding: space[4],
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  error: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[2],
    maxWidth: '320px',
    padding: space[4],
    borderRadius: radius.medium,
    textAlign: 'center',
    color: colors.label,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.destructive} 6%)`,
  },
  errorIcon: { color: colors.destructive },
  list: {
    minHeight: 0,
    flex: 1,
    paddingBlock: space[2],
    fontFamily: 'var(--diffs-font-family, var(--font-mono, monospace))',
    fontSize: text.subheadlineSize,
    lineHeight: text.bodyLeading,
  },
  line: { display: 'flex', width: 'max-content', minWidth: '100%' },
  number: {
    boxSizing: 'content-box',
    flexShrink: 0,
    paddingInline: space[3],
    textAlign: 'right',
    userSelect: 'none',
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
    borderRightWidth: '1px',
    borderRightStyle: 'solid',
    borderRightColor: `color-mix(in oklab, transparent, ${colors.separator} 65%)`,
  },
  content: {
    paddingInline: space[3],
    whiteSpace: 'pre',
    color: colors.label,
    fontVariantLigatures: 'var(--lody-font-ligatures, contextual)',
  },
});

type LoadedPage =
  | {
      readonly source: PagedFileSource;
      readonly page: number;
      readonly status: 'loaded';
      readonly text: string;
    }
  | {
      readonly source: PagedFileSource;
      readonly page: number;
      readonly status: 'error';
    };

/** One bounded page, virtual rows, no editor/LSP/HTML execution or accumulated cache. */
export function PagedFileViewer({
  source,
  active = true,
  targetLine,
  focusRequestSeq,
  onLoadFullForEdit,
  onOpenExternal,
}: {
  source: PagedFileSource;
  active?: boolean;
  targetLine?: number;
  focusRequestSeq?: number;
  onLoadFullForEdit?: () => void;
  onOpenExternal?: () => void;
}) {
  const { t } = useTranslation();
  const [page, setPage] = useState(0);
  const [retrySeq, setRetrySeq] = useState(0);
  const [loaded, setLoaded] = useState<LoadedPage>();
  const pages = Math.max(1, Math.ceil(source.sizeBytes / source.pageBytes));
  const current = Math.min(page, pages - 1);
  useEffect(() => {
    if (!active || !source.locateLine) return undefined;
    if (typeof targetLine !== 'number' || !Number.isSafeInteger(targetLine) || targetLine < 1) {
      return undefined;
    }
    const controller = new AbortController();
    void source.locateLine(targetLine, controller.signal).then(
      (offset) => {
        if (controller.signal.aborted || offset === null || offset < 0) return;
        const targetPage = Math.min(pages - 1, Math.floor(offset / source.pageBytes));
        setPage(targetPage);
      },
      () => undefined
    );
    return () => controller.abort();
  }, [active, focusRequestSeq, pages, source, targetLine]);
  useEffect(() => {
    if (!active) return undefined;
    const controller = new AbortController();
    void source.readPage(current, controller.signal).then(
      (text) => {
        if (!controller.signal.aborted)
          setLoaded({ source, page: current, status: 'loaded', text });
      },
      () => {
        if (!controller.signal.aborted) setLoaded({ source, page: current, status: 'error' });
      }
    );
    return () => controller.abort();
  }, [source, current, active, retrySeq]);
  const result = loaded?.source === source && loaded.page === current ? loaded : undefined;
  const loadedText = result?.status === 'loaded' ? result.text : undefined;
  const lines = useMemo(() => loadedText?.split(/\r\n|\n|\r/u), [loadedText]);
  const lineNumberStyle = useMemo(
    () => (lines ? { width: `${String(lines.length).length}ch` } : undefined),
    [lines]
  );
  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(styles.toolbar)}>
        <span>{t('sessions.fileViewer.paged', 'Large file · read-only')}</span>
        <span {...stylex.props(styles.size)}>{formatFileSize(source.sizeBytes)}</span>
        <Pagination
          layout="compact"
          jump
          size="small"
          page={current + 1}
          pages={pages}
          onPageChange={(next) => setPage(next - 1)}
          labels={{
            root: t('sessions.fileViewer.pagination', 'File pages'),
            previous: t('sessions.fileViewer.previousPage', 'Previous page'),
            next: t('sessions.fileViewer.nextPage', 'Next page'),
            jump: t('sessions.fileViewer.page', 'Page'),
            position: (shown, count) =>
              t('sessions.fileViewer.position', 'Page {{page}} of {{total}}', {
                page: shown,
                total: count,
              }),
          }}
        />
        {onLoadFullForEdit || onOpenExternal ? (
          <div {...stylex.props(styles.actions)}>
            {onLoadFullForEdit ? (
              <Button type="button" variant="ghost" size="small" onClick={onLoadFullForEdit}>
                {t('sessions.fileViewer.loadFullForEdit', 'Load full file to edit')}
              </Button>
            ) : null}
            {onOpenExternal ? (
              <Button type="button" variant="ghost" size="small" onClick={onOpenExternal}>
                {t('sessions.fileActions.openInDefaultApp', 'Open in default app')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {result?.status === 'error' ? (
        <div {...stylex.props(styles.notice)}>
          <div role="alert" {...stylex.props(styles.error)}>
            <AlertCircle size={18} aria-hidden="true" {...stylex.props(styles.errorIcon)} />
            {t(
              'sessions.fileViewer.pageUnavailable',
              'This page couldn’t be loaded. The file may have changed.'
            )}
            <Button
              type="button"
              size="mini"
              variant="secondary"
              onClick={() => {
                setLoaded(undefined);
                setRetrySeq((seq) => seq + 1);
              }}
            >
              {t('common.retry', 'Retry')}
            </Button>
          </div>
        </div>
      ) : lines === undefined ? (
        <div role="status" {...stylex.props(styles.notice)}>
          <Spinner size="small" label={null} />
          {t('sessions.fileViewer.loading', 'Loading file…')}
        </div>
      ) : (
        <VList
          key={`${current}:${source.sizeBytes}`}
          {...stylex.props(styles.list)}
          style={{ overflowX: 'auto' }}
          data={lines}
        >
          {(line, index) => (
            <div {...stylex.props(styles.line)}>
              <span aria-hidden="true" {...stylex.props(styles.number)} style={lineNumberStyle}>
                {index + 1}
              </span>
              <span data-text-selectable {...stylex.props(styles.content)}>
                {line || ' '}
              </span>
            </div>
          )}
        </VList>
      )}
    </div>
  );
}
