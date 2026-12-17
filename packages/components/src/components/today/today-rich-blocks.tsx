import * as stylex from '@stylexjs/stylex';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { parseTodayTable, type TodayTableAlign } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useMarkdownCodeTokens } from '../ai-gui/markdown-code-highlight';
import { CodeBlockCopyButton, markdownCodeTokenStyle } from '../ai-gui/markdown-code-block';

/**
 * Static code blocks and tables in Today rows
 * (.agents/docs/today-rich-nodes.md §4). The code block being edited keeps
 * this frame around the one Lexical editor; tables render read-only.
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

/**
 * A table node as a grid: header row emphasised, cells wrap up to 320 px,
 * horizontal scroll inside the row. Text that is not a table shows as text.
 */
export function TodayTableView(props: {
  text: string;
  onPointerDown?: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const table = useMemo(() => parseTodayTable(props.text), [props.text]);
  if (!table) return <>{props.text}</>;
  const align = (index: number) => {
    const value = table.align[index];
    return value ? ALIGN[value] : undefined;
  };
  return (
    <div
      {...stylex.props(styles.tableScroll)}
      data-today-table=""
      onPointerDown={props.onPointerDown}
    >
      <table {...stylex.props(styles.table)}>
        <thead>
          <tr>
            {table.header.map((cell, index) => (
              <th
                key={index}
                {...stylex.props(styles.cell, styles.headerCell)}
                style={{ textAlign: align(index) }}
              >
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, index) => (
                <td key={index} {...stylex.props(styles.cell)} style={{ textAlign: align(index) }}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
