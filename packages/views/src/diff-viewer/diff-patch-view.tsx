import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Columns2, FileCode2, Rows3 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '../lib/stylex';
import { MarkdownView } from '../markdown/markdown-view';
import { themeColors } from '../tokens/theme-colors.stylex';

export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export type DiffFileSummary = {
  path: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
};

export type DiffLineEntry = {
  type: 'context' | 'addition' | 'deletion' | 'hunk';
  oldLine?: number;
  newLine?: number;
  content: string;
};

export type InlineDiffComment = {
  id: string;
  lineNumber: number;
  author: string;
  timestamp?: string;
  body: string;
};

const styles = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
  },
  headerLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  filePath: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.label,
  },
  stats: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
    flexShrink: 0,
  },
  addedText: { color: themeColors.codeAdded },
  removedText: { color: themeColors.codeRemoved },
  modifiedText: { color: themeColors.modifiedFile },
  codeTable: {
    width: '100%',
    borderCollapse: 'collapse',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '12px',
    lineHeight: 1.55,
  },
  codeScroll: {
    overflowX: 'auto',
    backgroundColor: colors.background,
  },
  hunkRow: {
    backgroundColor: 'color-mix(in oklab, hsl(var(--primary)) 8%, transparent)',
    color: colors.secondaryLabel,
  },
  additionRow: {
    backgroundColor: 'color-mix(in oklab, hsl(var(--code-added)) 12%, transparent)',
  },
  deletionRow: {
    backgroundColor: 'color-mix(in oklab, hsl(var(--code-removed)) 12%, transparent)',
  },
  lineNum: {
    width: '36px',
    minWidth: '36px',
    paddingInline: space[2],
    textAlign: 'right',
    userSelect: 'none',
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  signCell: {
    width: '18px',
    minWidth: '18px',
    textAlign: 'center',
    userSelect: 'none',
    color: colors.secondaryLabel,
  },
  codeCell: {
    paddingInlineEnd: space[3],
    whiteSpace: 'pre',
    color: colors.label,
  },
  splitCell: {
    width: '50%',
    paddingInlineEnd: space[2],
    whiteSpace: 'pre',
    color: colors.label,
    verticalAlign: 'top',
  },
  splitDivider: {
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: colors.separator,
  },
  emptyCell: {
    backgroundColor: colors.secondaryBackground,
  },
  commentRow: {
    backgroundColor: colors.secondaryBackground,
    borderTopWidth: '1px',
    borderBottomWidth: '1px',
    borderTopStyle: 'solid',
    borderBottomStyle: 'solid',
    borderTopColor: colors.separator,
    borderBottomColor: colors.separator,
  },
  commentCard: {
    margin: space[2],
    borderRadius: radius.medium,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    padding: space[2],
    fontFamily: 'inherit',
  },
  commentMeta: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    marginBottom: space[1],
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  commentAuthor: {
    fontWeight: 600,
    color: colors.label,
  },
  listShell: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  fileRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    borderWidth: 0,
    borderRadius: radius.small,
    paddingInline: space[2],
    paddingBlock: space[1.5],
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: colors.label,
    textAlign: 'left',
    cursor: 'pointer',
  },
  fileRowSelected: {
    backgroundColor: {
      default: colors.selectedFill,
      ':hover': colors.selectedFill,
    },
  },
  fileRowLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  statusLetter: {
    width: '14px',
    flexShrink: 0,
    textAlign: 'center',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '11px',
    fontWeight: 600,
  },
  fileName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
  },
  glyph14: { width: '14px', height: '14px', flexShrink: 0, color: colors.secondaryLabel },
});

export function parseUnifiedPatchLines(patch: string): DiffLineEntry[] {
  const rows: DiffLineEntry[] = [];
  let oldLine = 1;
  let newLine = 1;

  for (const raw of patch.split('\n')) {
    if (raw.startsWith('@@')) {
      const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
      }
      rows.push({ type: 'hunk', content: raw });
    } else if (raw.startsWith('+') && !raw.startsWith('+++')) {
      rows.push({ type: 'addition', newLine: newLine++, content: raw.slice(1) });
    } else if (raw.startsWith('-') && !raw.startsWith('---')) {
      rows.push({ type: 'deletion', oldLine: oldLine++, content: raw.slice(1) });
    } else if (!raw.startsWith('---') && !raw.startsWith('+++') && !raw.startsWith('diff ')) {
      rows.push({
        type: 'context',
        oldLine: oldLine++,
        newLine: newLine++,
        content: raw.startsWith(' ') ? raw.slice(1) : raw,
      });
    }
  }
  return rows;
}

type SplitDiffRow =
  | { kind: 'hunk'; content: string }
  | { kind: 'pair'; left?: DiffLineEntry; right?: DiffLineEntry };

function buildSplitDiffRows(lines: readonly DiffLineEntry[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.type === 'hunk') {
      rows.push({ kind: 'hunk', content: line.content });
      i += 1;
      continue;
    }
    if (line.type === 'context') {
      rows.push({ kind: 'pair', left: line, right: line });
      i += 1;
      continue;
    }
    const deletions: DiffLineEntry[] = [];
    const additions: DiffLineEntry[] = [];
    while (i < lines.length && lines[i]!.type === 'deletion') {
      deletions.push(lines[i]!);
      i += 1;
    }
    while (i < lines.length && lines[i]!.type === 'addition') {
      additions.push(lines[i]!);
      i += 1;
    }
    const count = Math.max(deletions.length, additions.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({ kind: 'pair', left: deletions[k], right: additions[k] });
    }
  }
  return rows;
}

export interface DiffPatchViewProps {
  filePath: string;
  patch: string;
  additions?: number;
  deletions?: number;
  comments?: readonly InlineDiffComment[];
  defaultCollapsed?: boolean;
  showModeToggle?: boolean;
  headerActions?: ReactNode;
  className?: string;
}

export function DiffPatchView({
  filePath,
  patch,
  additions,
  deletions,
  comments = [],
  defaultCollapsed = false,
  showModeToggle = true,
  headerActions,
  className,
}: DiffPatchViewProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [splitMode, setSplitMode] = useState(false);
  const { t } = useTranslation();

  const lines = parseUnifiedPatchLines(patch);
  const computedAdditions = additions ?? lines.filter((line) => line.type === 'addition').length;
  const computedDeletions = deletions ?? lines.filter((line) => line.type === 'deletion').length;
  const commentsByLine = new Map<number, InlineDiffComment[]>();
  for (const comment of comments) {
    const existing = commentsByLine.get(comment.lineNumber) ?? [];
    existing.push(comment);
    commentsByLine.set(comment.lineNumber, existing);
  }

  return (
    <div {...withClassName(stylex.props(styles.shell), className)}>
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.headerLeft)}>
          <Button
            type="button"
            variant="ghost"
            size="mini"
            icon
            onClick={() => setCollapsed((prev) => !prev)}
            aria-label={
              collapsed
                ? t('sessions.fileDiff.expandDiff', 'Expand diff')
                : t('sessions.fileDiff.collapseDiff', 'Collapse diff')
            }
          >
            {collapsed ? (
              <ChevronRight {...stylex.props(styles.glyph14)} />
            ) : (
              <ChevronDown {...stylex.props(styles.glyph14)} />
            )}
          </Button>
          <FileCode2 {...stylex.props(styles.glyph14)} aria-hidden="true" />
          <span {...stylex.props(styles.filePath)} title={filePath}>
            {filePath}
          </span>
        </div>

        <div {...stylex.props(styles.stats)}>
          {computedAdditions > 0 ? (
            <span {...stylex.props(styles.addedText)}>+{computedAdditions}</span>
          ) : null}
          {computedDeletions > 0 ? (
            <span {...stylex.props(styles.removedText)}>-{computedDeletions}</span>
          ) : null}
          {showModeToggle ? (
            <Button
              type="button"
              variant="ghost"
              size="mini"
              icon
              onClick={() => setSplitMode((prev) => !prev)}
              aria-label={
                splitMode
                  ? t('sessions.fileDiff.switchToUnified', 'Switch to unified diff')
                  : t('sessions.fileDiff.switchToSplit', 'Switch to split diff')
              }
              title={
                splitMode
                  ? t('sessions.fileDiff.unifiedMode', 'Unified')
                  : t('sessions.fileDiff.splitMode', 'Split')
              }
            >
              {splitMode ? (
                <Rows3 {...stylex.props(styles.glyph14)} />
              ) : (
                <Columns2 {...stylex.props(styles.glyph14)} />
              )}
            </Button>
          ) : null}
          {headerActions}
        </div>
      </div>

      {!collapsed ? (
        <div {...stylex.props(styles.codeScroll)}>
          {splitMode ? (
            <table {...stylex.props(styles.codeTable)}>
              <tbody>
                {buildSplitDiffRows(lines).map((row, index) => {
                  if (row.kind === 'hunk') {
                    return (
                      <tr key={`hunk-${index}`} {...stylex.props(styles.hunkRow)}>
                        <td colSpan={6} {...stylex.props(styles.codeCell)}>
                          {row.content}
                        </td>
                      </tr>
                    );
                  }
                  const rightComments =
                    row.right?.newLine !== undefined
                      ? commentsByLine.get(row.right.newLine)
                      : undefined;
                  const leftDel = row.left?.type === 'deletion';
                  const rightAdd = row.right?.type === 'addition';
                  return (
                    <tr key={`split-${index}`}>
                      <td
                        {...stylex.props(
                          styles.lineNum,
                          leftDel && styles.deletionRow,
                          !row.left && styles.emptyCell
                        )}
                      >
                        {row.left?.oldLine ?? ''}
                      </td>
                      <td
                        {...stylex.props(
                          styles.signCell,
                          leftDel && styles.deletionRow,
                          leftDel && styles.removedText,
                          !row.left && styles.emptyCell
                        )}
                      >
                        {leftDel ? '-' : ' '}
                      </td>
                      <td
                        {...stylex.props(
                          styles.splitCell,
                          styles.splitDivider,
                          leftDel && styles.deletionRow,
                          !row.left && styles.emptyCell
                        )}
                      >
                        {row.left?.content ?? ''}
                      </td>
                      <td
                        {...stylex.props(
                          styles.lineNum,
                          rightAdd && styles.additionRow,
                          !row.right && styles.emptyCell
                        )}
                      >
                        {row.right?.newLine ?? ''}
                      </td>
                      <td
                        {...stylex.props(
                          styles.signCell,
                          rightAdd && styles.additionRow,
                          rightAdd && styles.addedText,
                          !row.right && styles.emptyCell
                        )}
                      >
                        {rightAdd ? '+' : ' '}
                      </td>
                      <td
                        {...stylex.props(
                          styles.splitCell,
                          rightAdd && styles.additionRow,
                          !row.right && styles.emptyCell
                        )}
                      >
                        <div>{row.right?.content ?? ''}</div>
                        {rightComments?.map((comment) => (
                          <div key={comment.id} {...stylex.props(styles.commentCard)}>
                            <div {...stylex.props(styles.commentMeta)}>
                              <span {...stylex.props(styles.commentAuthor)}>{comment.author}</span>
                              {comment.timestamp ? <span>{comment.timestamp}</span> : null}
                            </div>
                            <MarkdownView text={comment.body} size="sm" />
                          </div>
                        ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <table {...stylex.props(styles.codeTable)}>
              <tbody>
                {lines.map((line, index) => {
                  const lineComments =
                    line.newLine !== undefined ? commentsByLine.get(line.newLine) : undefined;
                  return (
                    <tr
                      key={`${index}-${line.oldLine ?? ''}-${line.newLine ?? ''}`}
                      {...stylex.props(
                        line.type === 'hunk' && styles.hunkRow,
                        line.type === 'addition' && styles.additionRow,
                        line.type === 'deletion' && styles.deletionRow
                      )}
                    >
                      <td {...stylex.props(styles.lineNum)}>{line.oldLine ?? ''}</td>
                      <td {...stylex.props(styles.lineNum)}>{line.newLine ?? ''}</td>
                      <td
                        {...stylex.props(
                          styles.signCell,
                          line.type === 'addition' && styles.addedText,
                          line.type === 'deletion' && styles.removedText
                        )}
                      >
                        {line.type === 'addition'
                          ? '+'
                          : line.type === 'deletion'
                            ? '-'
                            : line.type === 'hunk'
                              ? '⋯'
                              : ' '}
                      </td>
                      <td {...stylex.props(styles.codeCell)}>
                        <div>{line.content}</div>
                        {lineComments?.map((comment) => (
                          <div key={comment.id} {...stylex.props(styles.commentCard)}>
                            <div {...stylex.props(styles.commentMeta)}>
                              <span {...stylex.props(styles.commentAuthor)}>{comment.author}</span>
                              {comment.timestamp ? <span>{comment.timestamp}</span> : null}
                            </div>
                            <MarkdownView text={comment.body} size="sm" />
                          </div>
                        ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      ) : null}
    </div>
  );
}

const STATUS_LETTER: Record<DiffFileStatus, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
};

export interface ChangesFileListProps {
  files: readonly DiffFileSummary[];
  selectedPath?: string | null;
  onSelectFile?: (path: string) => void;
  className?: string;
}

export function ChangesFileList({
  files,
  selectedPath,
  onSelectFile,
  className,
}: ChangesFileListProps) {
  return (
    <div {...withClassName(stylex.props(styles.listShell), className)}>
      {files.map((file) => {
        const isSelected = file.path === selectedPath;
        return (
          <button
            key={file.path}
            type="button"
            onClick={() => onSelectFile?.(file.path)}
            {...stylex.props(styles.fileRow, isSelected && styles.fileRowSelected)}
          >
            <span {...stylex.props(styles.fileRowLeft)}>
              <span
                {...stylex.props(
                  styles.statusLetter,
                  file.status === 'added' && styles.addedText,
                  file.status === 'deleted' && styles.removedText,
                  (file.status === 'modified' || file.status === 'renamed') && styles.modifiedText
                )}
              >
                {STATUS_LETTER[file.status]}
              </span>
              <span {...stylex.props(styles.fileName)} title={file.path}>
                {file.path}
              </span>
            </span>
            <span {...stylex.props(styles.stats)}>
              {file.additions > 0 ? (
                <span {...stylex.props(styles.addedText)}>+{file.additions}</span>
              ) : null}
              {file.deletions > 0 ? (
                <span {...stylex.props(styles.removedText)}>-{file.deletions}</span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
