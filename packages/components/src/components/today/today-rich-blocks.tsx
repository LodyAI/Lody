import * as stylex from '@stylexjs/stylex';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Menu } from '@lody/ui/menu';
import { Textarea } from '@lody/ui/textarea';
import { useTranslation } from 'react-i18next';
import { parseTodayTable, type TodayTableAlign, type TodayTableEdit } from '@lody/shared';
import type { TodayTableCell } from './editor/today-editor-controller';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useMarkdownCodeTokens } from '../ai-gui/markdown-code-highlight';
import { CodeBlockCopyButton, markdownCodeTokenStyle } from '../ai-gui/markdown-code-block';

/**
 * Static code blocks and tables in Today rows
 * (.agents/docs/today-rich-nodes.md §4). The code block being edited keeps
 * this frame around the one Lexical editor; table cells are edited in place
 * through `TodayOutline.editTable`, never as node text.
 */

/** Code longer than this folds to it until "Show all". */
export const TODAY_CODE_FOLD_LINES = 20;

const styles = stylex.create({
  frame: {
    marginBlock: 2,
    borderRadius: radius.medium,
    backgroundColor: colors.wellBackground,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    minWidth: 0,
    overflow: 'hidden',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[2],
    height: 26,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  lang: { fontFamily: 'var(--font-mono)' },
  /** Shared by the static body and the editor so metrics match when the editor mounts. */
  code: {
    display: 'block',
    margin: 0,
    paddingInline: space[2],
    paddingBottom: space[2],
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'var(--lody-font-ligatures, contextual)',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
    whiteSpace: 'pre',
    overflowWrap: 'normal',
    overflowX: 'auto',
    tabSize: 2,
    cursor: 'text',
    outline: 'none',
  },
  line: { display: 'block', minHeight: text.subheadlineLeading },
  fold: {
    display: 'block',
    width: '100%',
    paddingBlock: space[1],
    borderWidth: 0,
    borderTopWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    cursor: 'pointer',
  },
  tableScroll: { overflowX: 'auto', minWidth: 0, marginBlock: 2 },
  table: {
    borderCollapse: 'collapse',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  cell: {
    maxWidth: 320,
    minWidth: 48,
    paddingBlock: space[1],
    paddingInline: space[2],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    verticalAlign: 'top',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  headerCell: { fontWeight: 600, backgroundColor: colors.wellBackground },
  editableCell: { position: 'relative', cursor: 'text' },
  selectedCell: {
    outlineWidth: 2,
    outlineStyle: 'solid',
    outlineColor: colors.accent,
    outlineOffset: -2,
  },
  cellMenuButton: { position: 'absolute', top: 0, right: 0 },
});

/** The frame around a code block: language label and copy button above the code. */
export function TodayCodeFrame(props: { code: string; lang: string; children: ReactNode }) {
  return (
    <div {...stylex.props(styles.frame)} data-today-code="">
      <div {...stylex.props(styles.header)} contentEditable={false}>
        <span {...stylex.props(styles.lang)}>{props.lang || 'text'}</span>
        <CodeBlockCopyButton code={props.code} />
      </div>
      {props.children}
    </div>
  );
}

/** Style props of the code body, for the editor element mounted in its place. */
export const todayCodeEditorProps = () => stylex.props(styles.code);

/** A code block's highlighted text; more than 20 lines fold until "Show all". */
export function TodayCodeView(props: {
  code: string;
  lang: string;
  onPointerDown?: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const lines = useMarkdownCodeTokens(props.code, props.lang, false);
  const folded = !expanded && lines.length > TODAY_CODE_FOLD_LINES;
  const shown = folded ? lines.slice(0, TODAY_CODE_FOLD_LINES) : lines;
  return (
    <TodayCodeFrame code={props.code} lang={props.lang}>
      <pre {...stylex.props(styles.code)} dir="ltr" onPointerDown={props.onPointerDown}>
        {shown.length === 0 ? <span {...stylex.props(styles.line)}>{'\u200b'}</span> : null}
        {shown.map((line, index) => (
          <span key={index} {...stylex.props(styles.line)}>
            {line.length === 0 || (line.length === 1 && line[0]?.content === '')
              ? null
              : line.map((token, tokenIndex) => (
                  <span key={tokenIndex} style={markdownCodeTokenStyle(token)}>
                    {token.content}
                  </span>
                ))}
            {index < shown.length - 1 ? '\n' : null}
          </span>
        ))}
      </pre>
      {lines.length > TODAY_CODE_FOLD_LINES ? (
        <button
          type="button"
          {...stylex.props(styles.fold)}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => setExpanded((value) => !value)}
        >
          {folded
            ? t('today.code.showAll', 'Show all {{count}} lines', { count: lines.length })
            : t('today.code.showLess', 'Show less')}
        </button>
      ) : null}
    </TodayCodeFrame>
  );
}

const ALIGN: Record<NonNullable<TodayTableAlign>, 'left' | 'center' | 'right'> = {
  left: 'left',
  center: 'center',
  right: 'right',
};

/** Table editing handed down by the row (desktop and Web; absent = read-only). */
export type TodayTableEditing = {
  /** A cell starts editing: the outline's text editor and block selection step aside. */
  begin: () => void;
  /** Write the cell and return the cell to edit next (`TodayEditorController.commitTableCell`). */
  commit: (
    cell: TodayTableCell,
    value: string,
    move: 'next' | 'previous' | 'none'
  ) => TodayTableCell | null;
  /** One row/column action, one undo step. */
  edit: (edit: TodayTableEdit) => void;
};

/**
 * A table node as a grid: header row emphasised, cells wrap up to 320 px,
 * horizontal scroll inside the row. Text that is not a table shows as text.
 * With `editing`, a click edits a cell in place: Enter commits, Shift+Enter
 * breaks the line, Tab / Shift+Tab move (Tab on the last cell adds a row),
 * Escape cancels; the edited cell's "⋯" holds the row and column actions.
 */
export function TodayTableView(props: {
  text: string;
  editing?: TodayTableEditing;
  onPointerDown?: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const { t } = useTranslation();
  const table = useMemo(() => parseTodayTable(props.text), [props.text]);
  const [cell, setCell] = useState<TodayTableCell | null>(null);
  const [typing, setTyping] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** The textarea already wrote (Enter/Tab/Escape): its blur must not write again. */
  const settled = useRef(false);
  const editing = props.editing;
  if (!table) return <>{props.text}</>;
  const align = (index: number) => {
    const value = table.align[index];
    return value ? ALIGN[value] : undefined;
  };
  const rows = [table.header, ...table.rows];
  const cols = table.header.length;

  const startTyping = (at: TodayTableCell) => {
    editing?.begin();
    settled.current = false;
    setCell(at);
    setTyping(true);
  };
  const finish = (value: string, move: 'next' | 'previous' | 'none') => {
    if (!editing || !cell) return;
    settled.current = true;
    const next = editing.commit(cell, value, move);
    if (next) startTyping(next);
    else setTyping(false);
  };
  const act = (edit: TodayTableEdit) => {
    editing?.edit(edit);
    setMenuOpen(false);
    setCell(null);
  };

  const renderCell = (value: string, at: TodayTableCell, header: boolean) => {
    const isEditing = !!editing && typing && cell?.row === at.row && cell.col === at.col;
    const selected = !!editing && cell?.row === at.row && cell.col === at.col;
    const Tag = header ? 'th' : 'td';
    return (
      <Tag
        key={at.col}
        data-today-table-cell={`${at.row}:${at.col}`}
        {...stylex.props(
          styles.cell,
          header && styles.headerCell,
          editing && styles.editableCell,
          selected && styles.selectedCell
        )}
        style={{ textAlign: align(at.col) }}
        onPointerDown={
          editing
            ? (event) => {
                if (event.button !== 0 || isEditing) return;
                if ((event.target as Element).closest('button')) return;
                event.preventDefault();
                startTyping(at);
              }
            : undefined
        }
      >
        {isEditing ? (
          <Textarea
            appearance="bare"
            resize="none"
            autoFocus
            rows={1}
            defaultValue={value}
            aria-label={t('today.table.cell', 'Table cell')}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              const target = event.currentTarget;
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                finish(target.value, 'none');
              } else if (event.key === 'Tab') {
                event.preventDefault();
                finish(target.value, event.shiftKey ? 'previous' : 'next');
              } else if (event.key === 'Escape') {
                event.preventDefault();
                settled.current = true;
                setTyping(false);
                setCell(null);
              }
            }}
            onBlur={(event) => {
              const keep =
                event.relatedTarget instanceof Node &&
                scrollRef.current?.contains(event.relatedTarget);
              if (!settled.current) {
                settled.current = true;
                editing?.commit(at, event.currentTarget.value, 'none');
              }
              setTyping(false);
              if (!keep) setCell(null);
            }}
          />
        ) : (
          value
        )}
        {selected ? (
          <TodayTableCellMenu
            at={at}
            rows={rows.length}
            cols={cols}
            open={menuOpen}
            onOpenChange={(open) => {
              setMenuOpen(open);
              if (!open) setCell(null);
            }}
            onAction={act}
          />
        ) : null}
      </Tag>
    );
  };

  return (
    <div
      ref={scrollRef}
      {...stylex.props(styles.tableScroll)}
      data-today-table=""
      onPointerDown={props.onPointerDown}
    >
      <table {...stylex.props(styles.table)}>
        <thead>
          <tr>{table.header.map((value, col) => renderCell(value, { row: 0, col }, true))}</tr>
        </thead>
        <tbody>
          {table.rows.map((row, index) => (
            <tr key={index}>
              {row.map((value, col) => renderCell(value, { row: index + 1, col }, false))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The edited cell's row and column actions; each is one `editTable` call. */
function TodayTableCellMenu(props: {
  at: TodayTableCell;
  rows: number;
  cols: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAction: (edit: TodayTableEdit) => void;
}) {
  const { t } = useTranslation();
  const { at, rows, cols, onAction } = props;
  const body = at.row > 0;
  return (
    <Menu.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Menu.Trigger
        render={
          <Button
            variant="ghost"
            size="mini"
            icon
            aria-label={t('today.table.actions', 'Row and column actions')}
            xstyle={styles.cellMenuButton}
          >
            <MoreHorizontal size={12} strokeWidth={1.5} />
          </Button>
        }
      />
      <Menu.Content side="bottom" align="end">
        {body ? (
          <Menu.Item onClick={() => onAction({ type: 'insertRow', index: at.row })}>
            {t('today.table.insertRowAbove', 'Insert row above')}
          </Menu.Item>
        ) : null}
        <Menu.Item onClick={() => onAction({ type: 'insertRow', index: at.row + 1 })}>
          {t('today.table.insertRowBelow', 'Insert row below')}
        </Menu.Item>
        {body && at.row > 1 ? (
          <Menu.Item onClick={() => onAction({ type: 'moveRow', from: at.row, to: at.row - 1 })}>
            {t('today.table.moveRowUp', 'Move row up')}
          </Menu.Item>
        ) : null}
        {body && at.row < rows - 1 ? (
          <Menu.Item onClick={() => onAction({ type: 'moveRow', from: at.row, to: at.row + 1 })}>
            {t('today.table.moveRowDown', 'Move row down')}
          </Menu.Item>
        ) : null}
        {body ? (
          <Menu.Item
            tone="destructive"
            onClick={() => onAction({ type: 'deleteRow', row: at.row })}
          >
            {t('today.table.deleteRow', 'Delete row')}
          </Menu.Item>
        ) : null}
        <Menu.Separator />
        <Menu.Item onClick={() => onAction({ type: 'insertColumn', index: at.col })}>
          {t('today.table.insertColumnLeft', 'Insert column left')}
        </Menu.Item>
        <Menu.Item onClick={() => onAction({ type: 'insertColumn', index: at.col + 1 })}>
          {t('today.table.insertColumnRight', 'Insert column right')}
        </Menu.Item>
        {at.col > 0 ? (
          <Menu.Item onClick={() => onAction({ type: 'moveColumn', from: at.col, to: at.col - 1 })}>
            {t('today.table.moveColumnLeft', 'Move column left')}
          </Menu.Item>
        ) : null}
        {at.col < cols - 1 ? (
          <Menu.Item onClick={() => onAction({ type: 'moveColumn', from: at.col, to: at.col + 1 })}>
            {t('today.table.moveColumnRight', 'Move column right')}
          </Menu.Item>
        ) : null}
        {cols > 1 ? (
          <Menu.Item
            tone="destructive"
            onClick={() => onAction({ type: 'deleteColumn', col: at.col })}
          >
            {t('today.table.deleteColumn', 'Delete column')}
          </Menu.Item>
        ) : null}
        <Menu.Separator />
        <Menu.Item onClick={() => onAction({ type: 'align', col: at.col, align: 'left' })}>
          {t('today.table.alignLeft', 'Align left')}
        </Menu.Item>
        <Menu.Item onClick={() => onAction({ type: 'align', col: at.col, align: 'center' })}>
          {t('today.table.alignCenter', 'Align center')}
        </Menu.Item>
        <Menu.Item onClick={() => onAction({ type: 'align', col: at.col, align: 'right' })}>
          {t('today.table.alignRight', 'Align right')}
        </Menu.Item>
      </Menu.Content>
    </Menu.Root>
  );
}
