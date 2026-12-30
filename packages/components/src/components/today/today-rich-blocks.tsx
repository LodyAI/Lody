import * as stylex from '@stylexjs/stylex';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Menu } from '@lody/ui/menu';
import { Textarea } from '@lody/ui/textarea';
import { Combobox } from '@lody/ui/combobox';
import { useTranslation } from 'react-i18next';
import {
  normalizeTodayCodeLang,
  parseTodayTable,
  type TodayTableAlign,
  type TodayTableEdit,
} from '@lody/shared';
import type { TodayTableCell } from './editor/today-editor-controller';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { conversation } from '@lody/views/conversation/tokens.stylex';
import { useMarkdownCodeTokens, type MarkdownCodeToken } from '../ai-gui/markdown-code-highlight';
import { CodeBlockCopyButton, markdownCodeTokenStyle } from '../ai-gui/markdown-code-block';

/**
 * Static code blocks and tables in Today rows
 * (.agents/docs/today-rich-nodes.md §4). The code block being edited keeps
 * this frame around the one Lexical editor; table cells are edited in place
 * through `TodayOutline.editTable`, never as node text.
 */

/** Code longer than this folds to it until "Show all". */
export const TODAY_CODE_FOLD_LINES = 20;

const DARK =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';
const CODE_LEADING = 'calc(var(--ui-font-size, 14px) * 21 / 14)';
const HEADER_HEIGHT = 28;

const styles = stylex.create({
  /** The chat's code surface: a step off the page, a hairline edge, the chat block's radius. */
  frame: {
    // Code shows what was typed (`<=`, not ≤) and the caret never drifts off a
    // glyph; the global `pre` rule reads this variable, so it is set here.
    '--lody-font-ligatures': 'none',
    position: 'relative',
    minWidth: 0,
    overflow: 'hidden',
    borderRadius: radius.small,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: conversation.codeBorder,
    backgroundColor: { default: conversation.codeFill, [DARK]: conversation.codeDarkFill },
    color: conversation.codeText,
    transitionProperty: 'border-color',
    transitionDuration: '120ms',
  },
  /** Editing changes only the edge's colour, never a size. */
  frameEditing: {
    borderColor: `color-mix(in srgb, ${colors.accent} 55%, ${conversation.codeBorder})`,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    height: HEADER_HEIGHT,
    // The label's text lines up with the code below it.
    paddingInlineStart: 6,
    paddingInlineEnd: space[1],
    userSelect: 'none',
  },
  langButton: {
    gap: 2,
    paddingInline: 6,
    fontFamily: 'var(--font-mono)',
    fontSize: text.captionSize,
    letterSpacing: '0.02em',
  },
  langText: { maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  /**
   * A language menu, not a page-long select: narrow, and about ten rows tall
   * before it scrolls (the popup caps its height at `--available-height`).
   */
  langMenu: { width: 208, '--available-height': '280px' },
  langOption: { fontFamily: 'var(--font-mono)', fontSize: text.footnoteSize },
  langLabel: {
    paddingInline: 8,
    fontFamily: 'var(--font-mono)',
    fontSize: text.captionSize,
    letterSpacing: '0.02em',
    color: conversation.codeMeta,
  },
  /** Copy shows on hover or while the block has focus; always on touch screens. */
  copy: {
    display: 'inline-flex',
    opacity: {
      default: 0,
      ':is([data-today-code]:hover *, [data-today-code]:focus-within *, [data-editing] *)': 1,
      '@media (hover: none)': 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: '120ms',
  },
  /** One scroller and one grid cell for the highlighted lines and the editor over them. */
  scroll: {
    display: 'grid',
    gridTemplateColumns: 'minmax(100%, max-content)',
    overflowX: 'auto',
    overflowY: 'hidden',
  },
  scrollFolded: {
    maskImage: `linear-gradient(to bottom, black calc(100% - 3 * ${CODE_LEADING}), transparent)`,
  },
  /** Shared by the highlighted lines and the editor: one metric, so they coincide. */
  code: {
    gridArea: '1 / 1',
    display: 'block',
    boxSizing: 'border-box',
    minWidth: 0,
    margin: 0,
    paddingTop: 0,
    paddingBottom: space[3],
    paddingInline: space[3],
    borderWidth: 0,
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'none',
    fontSize: text.subheadlineSize,
    fontWeight: 400,
    lineHeight: CODE_LEADING,
    letterSpacing: 0,
    whiteSpace: 'pre',
    overflowWrap: 'normal',
    wordBreak: 'normal',
    tabSize: 2,
    cursor: 'text',
    outline: 'none',
    backgroundColor: 'transparent',
  },
  tokens: {
    color: conversation.codeText,
    visibility: { default: 'visible', ':is([data-composing] *)': 'hidden' },
  },
  /** The editor's own glyphs are invisible; its caret and selection show over the colours. */
  editor: {
    color: { default: 'transparent', ':is([data-composing] *)': conversation.codeText },
    caretColor: colors.label,
    overflow: 'visible',
    '::selection': { backgroundColor: `color-mix(in srgb, ${colors.accent} 32%, transparent)` },
  },
  line: { display: 'block', minHeight: CODE_LEADING },
  fold: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    width: '100%',
    height: HEADER_HEIGHT,
    marginTop: -8,
    position: 'relative',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: { default: conversation.codeMeta, ':hover': conversation.codeText },
    fontSize: text.captionSize,
    cursor: 'pointer',
  },
  foldChevron: { transitionProperty: 'transform', transitionDuration: '120ms' },
  foldChevronUp: { transform: 'rotate(180deg)' },
  /** The gutter at the end holds the active row's action pill. */
  tableScroll: { overflowX: 'auto', minWidth: 0, marginBlock: 2, paddingInlineEnd: 28 },
  /** The code block's materials: a hairline grid, an 8px outer radius, a faint header. */
  table: {
    borderCollapse: 'separate',
    borderSpacing: 0,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: conversation.codeBorder,
    borderRadius: radius.small,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  cell: {
    maxWidth: 320,
    minWidth: 48,
    paddingBlock: 6,
    paddingInline: 10,
    borderWidth: 0,
    borderStyle: 'solid',
    borderColor: conversation.codeBorder,
    borderInlineEndWidth: { default: 1, ':last-child': 0 },
    borderBottomWidth: {
      default: 1,
      ':is(tbody > tr:last-child > *, thead:last-child > tr > *)': 0,
    },
    verticalAlign: 'top',
    textAlign: 'start',
    fontWeight: 400,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  headerCell: {
    fontWeight: 500,
    backgroundColor: { default: conversation.codeFill, [DARK]: conversation.codeDarkFill },
    borderStartStartRadius: { default: 0, ':first-child': 7 },
    borderStartEndRadius: { default: 0, ':last-child': 7 },
  },
  editableCell: { position: 'relative', cursor: 'text' },
  selectedCell: {
    outlineWidth: 2,
    outlineStyle: 'solid',
    outlineColor: colors.accent,
    outlineOffset: -2,
  },
  /** A small raised pill on the cell's right edge, clear of right-aligned text. */
  /**
   * The active cell's actions sit in a gutter past the end of its row, so they
   * never cover a cell's text (a right-aligned value or a narrow neighbour).
   */
  cellMenuButton: {
    position: 'absolute',
    top: '50%',
    right: -26,
    zIndex: 1,
    transform: 'translateY(-50%)',
  },
  cellGhost: { visibility: 'hidden' },
  /** Exactly over the cell's own text box: same padding, font and wrapping. */
  cellInput: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    boxSizing: 'border-box',
    paddingBlock: 6,
    paddingInline: 10,
    fontWeight: 'inherit',
    lineHeight: 'inherit',
    letterSpacing: 'inherit',
    textAlign: 'inherit',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    overflow: 'hidden',
  },
});

/**
 * A code block: a slim header (language at left, copy at right) over its
 * highlighted lines. While the node is edited, `editor` (the one Lexical root)
 * lies transparent over the same highlighted lines in the same grid cell and
 * scroller, so focusing, typing and leaving never move a pixel and the code
 * stays highlighted throughout. More than 20 lines fold until "Show all"
 * (never while editing).
 */
export function TodayCodeBlock(props: {
  code: string;
  lang: string;
  /** Set when the language can be changed here (desktop/Web). */
  onLangChange?: (lang: string) => void;
  /** The editor root, while this node is being edited. */
  editor?: ReactNode;
  onPointerDown?: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [composing, setComposing] = useState(false);
  const lines = useSteadyCodeTokens(props.code, props.lang);
  const editing = props.editor != null;
  const foldable = !editing && lines.length > TODAY_CODE_FOLD_LINES;
  const folded = foldable && !expanded;
  const shown = folded ? lines.slice(0, TODAY_CODE_FOLD_LINES) : lines;
  return (
    <div
      {...stylex.props(styles.frame, editing && styles.frameEditing)}
      data-today-code=""
      data-shiki-palette=""
      data-editing={editing ? '' : undefined}
    >
      <div {...stylex.props(styles.header)} contentEditable={false}>
        {props.onLangChange ? (
          <TodayCodeLangPicker lang={props.lang} onChange={props.onLangChange} />
        ) : (
          <span {...stylex.props(styles.langLabel)}>
            {props.lang || t('today.code.plainText', 'Plain text')}
          </span>
        )}
        <span {...stylex.props(styles.copy)}>
          <CodeBlockCopyButton code={props.code} />
        </span>
      </div>
      {/* An IME's preedit is not in the node text yet: the editor's own glyphs
          show over hidden colours until the composition ends. */}
      <div
        {...stylex.props(styles.scroll, folded && styles.scrollFolded)}
        data-composing={composing ? '' : undefined}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
      >
        <pre
          {...stylex.props(styles.code, styles.tokens)}
          dir="ltr"
          aria-hidden={editing || undefined}
          data-today-code-tokens=""
          onPointerDown={props.onPointerDown}
        >
          {shown.map((line, index) => (
            <span key={index} {...stylex.props(styles.line)}>
              {line.map((token, tokenIndex) =>
                token.content ? (
                  <span key={tokenIndex} style={markdownCodeTokenStyle(token)}>
                    {token.content}
                  </span>
                ) : null
              )}
              {index < shown.length - 1 ? '\n' : null}
            </span>
          ))}
        </pre>
        {props.editor}
      </div>
      {foldable ? (
        <button
          type="button"
          {...stylex.props(styles.fold)}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => setExpanded((value) => !value)}
        >
          {folded
            ? t('today.code.showAll', 'Show all {{count}} lines', { count: lines.length })
            : t('today.code.showLess', 'Show less')}
          <ChevronDown
            size={12}
            strokeWidth={2}
            {...stylex.props(styles.foldChevron, !folded && styles.foldChevronUp)}
          />
        </button>
      ) : null}
    </div>
  );
}

/**
 * The chat highlighter's tokens, kept steady while typing: until the worker
 * answers for the new text, a line whose text is unchanged keeps its previous
 * colours instead of the whole block flashing back to plain text.
 */
function useSteadyCodeTokens(code: string, lang: string): MarkdownCodeToken[][] {
  const lines = useMarkdownCodeTokens(code, lang, false);
  const known = useRef(new Map<string, MarkdownCodeToken[]>());
  return useMemo(() => {
    const colored = lines.some((line) => line.some((token) => token.color || token.htmlStyle));
    if (colored) {
      known.current = new Map(lines.map((line) => [lineText(line), line]));
      return lines;
    }
    return lines.map((line) => known.current.get(lineText(line)) ?? line);
  }, [lines]);
}

const lineText = (line: MarkdownCodeToken[]) => line.map((token) => token.content).join('');

/** Languages offered first; any other word can be typed. */
export const TODAY_CODE_LANGS = [
  'bash',
  'c',
  'cpp',
  'csharp',
  'css',
  'diff',
  'go',
  'html',
  'java',
  'javascript',
  'json',
  'kotlin',
  'markdown',
  'python',
  'ruby',
  'rust',
  'sh',
  'sql',
  'swift',
  'toml',
  'ts',
  'tsx',
  'typescript',
  'yaml',
] as const;

/**
 * What the language list offers for a query: every language and "Plain text"
 * (`''`) when empty; otherwise the matches, best first, then the typed word
 * itself when no language is exactly it — so Enter on the first row always
 * commits what was meant.
 */
export function todayCodeLangOptions(query: string): string[] {
  const typed = normalizeTodayCodeLang(query);
  if (!typed) return ['', ...TODAY_CODE_LANGS];
  const matches = TODAY_CODE_LANGS.filter((lang) => lang.includes(typed)).sort(
    (a, b) =>
      Number(b === typed) - Number(a === typed) ||
      Number(b.startsWith(typed)) - Number(a.startsWith(typed))
  );
  return matches[0] === typed ? matches : [...matches, typed];
}

/**
 * The code block's language: a small muted `ts ⌄` in the header that opens a
 * searchable list of common languages; any typed word is taken too, and
 * "Plain text" clears it. Enter commits the highlighted (first) row.
 */
function TodayCodeLangPicker(props: { lang: string; onChange: (lang: string) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const anchor = useRef<HTMLButtonElement>(null);
  const items = useMemo(() => todayCodeLangOptions(query), [query]);
  const plain = t('today.code.plainText', 'Plain text');
  return (
    <>
      <Button
        ref={anchor}
        variant="ghost"
        size="mini"
        labelColor={conversation.codeMeta}
        xstyle={styles.langButton}
        aria-label={t('today.code.language', 'Code language')}
        aria-haspopup="listbox"
        aria-expanded={open}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => setOpen((value) => !value)}
      >
        <span {...stylex.props(styles.langText)}>{props.lang || plain}</span>
        <ChevronDown size={12} strokeWidth={2} />
      </Button>
      <Combobox.Root
        items={items}
        filter={null}
        open={open}
        onOpenChange={(next: boolean) => {
          setOpen(next);
          if (!next) setQuery('');
        }}
        autoHighlight
        value={props.lang}
        inputValue={query}
        onInputValueChange={(value: string) => setQuery(value)}
        itemToStringLabel={(lang: string) => lang || plain}
        onValueChange={(lang: string | null) => {
          props.onChange(lang ?? '');
          setQuery('');
          setOpen(false);
        }}
      >
        <Combobox.Content
          anchor={anchor}
          align="start"
          className={stylex.props(styles.langMenu).className}
          search={
            <Combobox.Search
              aria-label={t('today.code.languageSearch', 'Language')}
              placeholder={t('today.code.languageSearch', 'Language')}
            />
          }
        >
          {(lang: string) => (
            <Combobox.Item key={lang || 'plain'} value={lang}>
              <span {...stylex.props(lang !== '' && styles.langOption)}>{lang || plain}</span>
            </Combobox.Item>
          )}
        </Combobox.Content>
      </Combobox.Root>
    </>
  );
}

/** Style props of the editor root laid over a code block's highlighted lines. */
export const todayCodeEditorProps = () => stylex.props(styles.code, styles.editor);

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
  /** A cell to start editing as the table appears (a table just made from an empty node). */
  takePendingCell?: () => TodayTableCell | null;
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
  /** The edited cell's text: drawn hidden under the textarea so the cell sizes to it. */
  const [draft, setDraft] = useState('');
  const [editId, setEditId] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** Active cell edit session: commits at most once and lets stale blurs be ignored. */
  const activeEdit = useRef<{ id: number; cell: TodayTableCell; settled: boolean } | null>(null);
  const nextEditId = useRef(0);
  const editing = props.editing;
  const startRef = useRef<((at: TodayTableCell) => void) | null>(null);
  useEffect(() => {
    if (!editing) {
      activeEdit.current = null;
      setTyping(false);
      setCell(null);
      return;
    }
    const pending = editing.takePendingCell?.();
    if (pending) startRef.current?.(pending);
  }, [editing]);
  if (!table) return <>{props.text}</>;
  const align = (index: number) => {
    const value = table.align[index];
    return value ? ALIGN[value] : undefined;
  };
  const rows = [table.header, ...table.rows];
  const cols = table.header.length;

  const commitActive = () => {
    const current = activeEdit.current;
    if (!editing || !current || current.settled) return;
    current.settled = true;
    editing.commit(current.cell, inputRef.current?.value ?? draft, 'none');
  };
  const startTyping = (at: TodayTableCell) => {
    commitActive();
    editing?.begin();
    const id = ++nextEditId.current;
    activeEdit.current = { id, cell: at, settled: false };
    setEditId(id);
    setDraft(rows[at.row]?.[at.col] ?? '');
    setCell(at);
    setTyping(true);
  };
  startRef.current = startTyping;
  const finish = (value: string, move: 'next' | 'previous' | 'none') => {
    const current = activeEdit.current;
    if (!editing || !current) return;
    current.settled = true;
    const next = editing.commit(current.cell, value, move);
    if (next) startTyping(next);
    else {
      activeEdit.current = null;
      setTyping(false);
    }
  };
  const act = (edit: TodayTableEdit) => {
    commitActive();
    activeEdit.current = null;
    editing?.edit(edit);
    setMenuOpen(false);
    setTyping(false);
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
                // React bubbles the cell menu's portaled presses through here too.
                if (!event.currentTarget.contains(event.target as Node)) return;
                if ((event.target as Element).closest('button')) return;
                event.preventDefault();
                startTyping(at);
              }
            : undefined
        }
      >
        {isEditing ? (
          <>
            {/* The hidden draft keeps the cell's size; the textarea overlays it exactly. */}
            <span aria-hidden {...stylex.props(styles.cellGhost)}>
              {draft.endsWith('\n') || draft === '' ? `${draft}\u200b` : draft}
            </span>
            <Textarea
              ref={inputRef}
              appearance="bare"
              resize="none"
              autoFocus
              rows={1}
              defaultValue={value}
              xstyle={styles.cellInput}
              onInput={(event) => setDraft(event.currentTarget.value)}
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
                  if (activeEdit.current) activeEdit.current.settled = true;
                  activeEdit.current = null;
                  setTyping(false);
                  setCell(null);
                }
              }}
              onBlur={(event) => {
                const current = activeEdit.current;
                if (!current || current.id !== editId) return;
                const keep =
                  event.relatedTarget instanceof Node &&
                  scrollRef.current?.contains(event.relatedTarget);
                if (!current.settled) {
                  current.settled = true;
                  editing?.commit(at, event.currentTarget.value, 'none');
                }
                activeEdit.current = null;
                setTyping(false);
                if (!keep) setCell(null);
              }}
            />
          </>
        ) : (
          value
        )}
        {cell && at.row === cell.row && at.col === cols - 1 ? (
          <TodayTableCellMenu
            at={cell}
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
            variant="secondary"
            size="mini"
            icon
            width={20}
            height={16}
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
