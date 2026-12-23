/**
 * Structured content primitives for GenUI: `CodeBlock`, `Diff`, and `Link`.
 * Built with @lody/ui design tokens so code snippets, draft comparisons, and
 * external references render cleanly inside interactive surfaces.
 */
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { useState } from 'react';
import type { GenuiProps } from './genui-catalog';

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const SAFE_LINK_PROTOCOL = /^(?:https?:|mailto:)/i;

const styles = stylex.create({
  codeCard: {
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    overflow: 'hidden',
    backgroundColor: `color-mix(in oklab, ${colors.label} 3%, transparent)`,
    width: '100%',
    minWidth: 0,
  },
  codeHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[1.5],
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  codeCopyBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    cursor: 'pointer',
    fontSize: text.footnoteSize,
    paddingBlock: '2px',
    paddingInline: space[1.5],
    borderRadius: radius.small,
  },
  codePre: {
    margin: 0,
    padding: space[3],
    overflowX: 'auto',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.86em',
    lineHeight: 1.55,
    color: colors.label,
    whiteSpace: 'pre',
  },
  diffCard: {
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    overflow: 'hidden',
    backgroundColor: colors.elevatedBackground,
    width: '100%',
    minWidth: 0,
  },
  diffHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  diffBody: {
    padding: space[3],
    fontSize: text.subheadlineSize,
    lineHeight: 1.6,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  diffMono: {
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.86em',
  },
  diffRemovedInline: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 18%, transparent)`,
    color: colors.destructive,
    textDecoration: 'line-through',
    borderRadius: '3px',
    paddingInline: '2px',
  },
  diffAddedInline: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 18%, transparent)`,
    color: colors.success,
    borderRadius: '3px',
    paddingInline: '2px',
  },
  diffLineList: {
    display: 'flex',
    flexDirection: 'column',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.85em',
    lineHeight: 1.55,
    overflowX: 'auto',
  },
  diffLine: {
    display: 'flex',
    gap: space[2],
    paddingBlock: '1px',
    paddingInline: space[3],
    whiteSpace: 'pre',
  },
  diffLineRemoved: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 12%, transparent)`,
    color: colors.destructive,
  },
  diffLineAdded: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 12%, transparent)`,
    color: colors.success,
  },
  diffGutter: {
    userSelect: 'none',
    opacity: 0.7,
    width: '12px',
    flexShrink: 0,
  },
  diffLegend: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[3],
    fontSize: text.footnoteSize,
  },
  link: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '3px',
    color: colors.accent,
    textDecoration: { default: 'none', ':hover': 'underline' },
    fontWeight: 500,
    cursor: 'pointer',
  },
});

type DiffOp = { kind: 'same' | 'removed' | 'added'; value: string };

function computeLcsDiff(a: readonly string[], b: readonly string[]): DiffOp[] {
  const m = a.length;
  const n = b.length;
  // Cap DP matrix size for untrusted model strings; fall back to replace.
  if (m * n > 40_000) {
    const out: DiffOp[] = [];
    if (m) out.push({ kind: 'removed', value: a.join('') });
    if (n) out.push({ kind: 'added', value: b.join('') });
    return out;
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'same', value: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'removed', value: a[i] });
      i += 1;
    } else {
      ops.push({ kind: 'added', value: b[j] });
      j += 1;
    }
  }
  while (i < m) ops.push({ kind: 'removed', value: a[i++] });
  while (j < n) ops.push({ kind: 'added', value: b[j++] });
  return ops;
}

export function GenuiCodeBlock({ code, language, title, children }: GenuiProps) {
  const [copied, setCopied] = useState(false);
  const textContent =
    typeof code === 'string'
      ? code
      : typeof children === 'string'
        ? children
        : Array.isArray(children)
          ? children.map((c) => (typeof c === 'string' ? c : '')).join('')
          : '';
  const lang = str(language);
  const headerText = str(title) || lang;

  const handleCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(textContent).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div {...stylex.props(styles.codeCard)} data-genui-codeblock={lang || undefined}>
      {headerText ? (
        <div {...stylex.props(styles.codeHeader)}>
          <span>{headerText}</span>
          <button type="button" {...stylex.props(styles.codeCopyBtn)} onClick={handleCopy}>
            {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      ) : null}
      <pre {...stylex.props(styles.codePre)}>
        <code>{textContent}</code>
      </pre>
    </div>
  );
}

export function GenuiDiff({ before, after, title, mode, mono }: GenuiProps) {
  const left = str(before);
  const right = str(after);
  const titleText = str(title);
  const isLines = mode === 'lines' || left.includes('\n') || right.includes('\n');
  const isMono = Boolean(mono) || isLines;

  const lineOps = isLines ? computeLcsDiff(left.split('\n'), right.split('\n')) : null;
  const wordOps = !isLines
    ? computeLcsDiff(left.split(/(\s+)/).filter(Boolean), right.split(/(\s+)/).filter(Boolean))
    : null;

  return (
    <div {...stylex.props(styles.diffCard)} data-genui-diff={isLines ? 'lines' : 'inline'}>
      {titleText ? (
        <div {...stylex.props(styles.diffHeader)}>
          <span>{titleText}</span>
          <span {...stylex.props(styles.diffLegend)}>
            <span {...stylex.props(styles.diffRemovedInline)}>Removed</span>
            <span {...stylex.props(styles.diffAddedInline)}>Added</span>
          </span>
        </div>
      ) : null}
      {lineOps ? (
        <div {...stylex.props(styles.diffLineList)}>
          {lineOps.map((op, idx) => (
            <div
              key={idx}
              {...stylex.props(
                styles.diffLine,
                op.kind === 'removed' && styles.diffLineRemoved,
                op.kind === 'added' && styles.diffLineAdded
              )}
            >
              <span {...stylex.props(styles.diffGutter)}>
                {op.kind === 'removed' ? '−' : op.kind === 'added' ? '+' : ' '}
              </span>
              <span>{op.value}</span>
            </div>
          ))}
        </div>
      ) : (
        <div {...stylex.props(styles.diffBody, isMono && styles.diffMono)}>
          {wordOps?.map((op, idx) =>
            op.kind === 'same' ? (
              <span key={idx}>{op.value}</span>
            ) : (
              <span
                key={idx}
                {...stylex.props(
                  op.kind === 'removed' ? styles.diffRemovedInline : styles.diffAddedInline
                )}
              >
                {op.value}
              </span>
            )
          )}
        </div>
      )}
    </div>
  );
}

export function GenuiLink({ href, children }: GenuiProps) {
  const raw = str(href).trim();
  const safeHref = SAFE_LINK_PROTOCOL.test(raw) ? raw : undefined;
  const label = children ?? raw;
  if (!safeHref) return <span>{label}</span>;
  return (
    <a href={safeHref} target="_blank" rel="noopener noreferrer" {...stylex.props(styles.link)}>
      <span>{label}</span>
      <ExternalLink size={12} aria-hidden />
    </a>
  );
}
