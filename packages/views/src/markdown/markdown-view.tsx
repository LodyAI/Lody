import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '../lib/stylex';

const styles = stylex.create({
  root: {
    color: colors.label,
    fontSize: text.bodySize,
    lineHeight: 1.55,
    overflowWrap: 'anywhere',
  },
  compact: {
    fontSize: text.subheadlineSize,
    lineHeight: 1.45,
  },
  p: {
    marginBlock: 0,
    marginBottom: space[2],
    ':last-child': { marginBottom: 0 },
  },
  heading: {
    marginTop: space[3],
    marginBottom: space[1.5],
    fontWeight: 600,
    lineHeight: 1.3,
    ':first-child': { marginTop: 0 },
  },
  list: {
    marginBlock: 0,
    marginBottom: space[2],
    paddingInlineStart: space[4],
    ':last-child': { marginBottom: 0 },
  },
  listItem: {
    marginBottom: space[1],
  },
  inlineCode: {
    borderRadius: radius.mini,
    backgroundColor: colors.wellBackground,
    paddingInline: '4px',
    paddingBlock: '1px',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '0.88em',
  },
  pre: {
    marginBlock: space[2],
    overflowX: 'auto',
    borderRadius: radius.medium,
    backgroundColor: colors.wellBackground,
    padding: space[2],
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '0.85em',
    lineHeight: 1.5,
  },
  blockquote: {
    marginBlock: space[2],
    marginInline: 0,
    borderInlineStartWidth: '2px',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
    paddingInlineStart: space[3],
    color: colors.secondaryLabel,
  },
  link: {
    color: colors.accent,
    textDecorationLine: { default: 'none', ':hover': 'underline' },
    cursor: 'pointer',
  },
  tableWrap: {
    overflowX: 'auto',
    marginBlock: space[2],
  },
  table: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '0.9em',
  },
  cell: {
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    paddingInline: space[2],
    paddingBlock: space[1],
    textAlign: 'left',
  },
  headerCell: {
    backgroundColor: colors.secondaryBackground,
    fontWeight: 600,
  },
});

export interface MarkdownViewProps {
  text: string;
  size?: 'sm' | 'md';
  className?: string;
  xstyle?: stylex.StyleXStyles;
  onOpenUrl?: (url: string) => void;
}

export function MarkdownView({
  text: content,
  size = 'md',
  className,
  xstyle,
  onOpenUrl,
}: MarkdownViewProps): ReactNode {
  return (
    <div
      data-text-selectable=""
      {...withClassName(
        stylex.props(styles.root, size === 'sm' && styles.compact, xstyle),
        className
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p {...stylex.props(styles.p)}>{children}</p>,
          h1: ({ children }) => <h3 {...stylex.props(styles.heading)}>{children}</h3>,
          h2: ({ children }) => <h3 {...stylex.props(styles.heading)}>{children}</h3>,
          h3: ({ children }) => <h4 {...stylex.props(styles.heading)}>{children}</h4>,
          ul: ({ children }) => <ul {...stylex.props(styles.list)}>{children}</ul>,
          ol: ({ children }) => <ol {...stylex.props(styles.list)}>{children}</ol>,
          li: ({ children }) => <li {...stylex.props(styles.listItem)}>{children}</li>,
          blockquote: ({ children }) => (
            <blockquote {...stylex.props(styles.blockquote)}>{children}</blockquote>
          ),
          pre: ({ children }) => <pre {...stylex.props(styles.pre)}>{children}</pre>,
          code: ({ className: codeClass, children }) => {
            const isBlock = Boolean(codeClass && /language-/.test(codeClass));
            if (isBlock) return <code>{children}</code>;
            return <code {...stylex.props(styles.inlineCode)}>{children}</code>;
          },
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={
                onOpenUrl && href
                  ? (event) => {
                      event.preventDefault();
                      onOpenUrl(href);
                    }
                  : undefined
              }
              {...stylex.props(styles.link)}
            >
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div {...stylex.props(styles.tableWrap)}>
              <table {...stylex.props(styles.table)}>{children}</table>
            </div>
          ),
          th: ({ children }) => (
            <th {...stylex.props(styles.cell, styles.headerCell)}>{children}</th>
          ),
          td: ({ children }) => <td {...stylex.props(styles.cell)}>{children}</td>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
