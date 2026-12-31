import { isValidElement, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

export interface NextMarkdownLabels {
  copy: string;
  copied: string;
  failed: string;
}

export interface NextMarkdownProps {
  text: string;
  labels: NextMarkdownLabels;
  maxChars?: number;
}

export const NEXT_MARKDOWN_MAX_CHARS = 64 * 1024;
export const NEXT_MARKDOWN_MAX_LINES = 1000;
export const NEXT_MARKDOWN_MAX_TABLE_PIPES = 500;

const DISALLOWED_ELEMENTS = [
  'iframe',
  'script',
  'style',
  'object',
  'embed',
  'form',
  'link',
  'meta',
  'video',
  'audio',
  'source',
  'svg',
] as const;

const REMARK_PLUGINS = [remarkGfm];
const SAFE_LANG_RE = /^[a-zA-Z0-9_+#.-]{1,24}$/;

/** Checks char, line, and GFM table pipe budgets in one O(n) pass before parsing. */
function withinBudget(text: string, maxChars: number): boolean {
  if (!text || text.length > maxChars) return false;
  let lines = 1;
  let pipes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines += 1;
      if (lines > NEXT_MARKDOWN_MAX_LINES) return false;
    } else if (code === 124) {
      pipes += 1;
      if (pipes > NEXT_MARKDOWN_MAX_TABLE_PIPES) return false;
    }
  }
  return true;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function CodeBlock({
  code,
  lang,
  labels,
}: {
  code: string;
  lang: string | null;
  labels: NextMarkdownLabels;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'error'>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    clearTimeout(timerRef.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(code);
      if (!mountedRef.current) return;
      setState('copied');
    } catch {
      if (!mountedRef.current) return;
      setState('error');
    }
    timerRef.current = setTimeout(() => {
      if (mountedRef.current) setState('idle');
    }, 1800);
  };

  const label =
    state === 'copied' ? labels.copied : state === 'error' ? labels.failed : labels.copy;

  return (
    <div className="nx-md-code-wrap" data-testid="next-md-code">
      <div className="nx-md-code-head">
        {lang ? <span className="nx-md-code-lang">{lang}</span> : null}
        <button
          type="button"
          className="nx-md-code-copy nx-focusable"
          data-testid="next-md-copy"
          data-state={state}
          aria-label={label}
          onClick={() => void handleCopy()}
        >
          {label}
        </button>
      </div>
      <pre className="nx-md-code nx-scroll">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function buildComponents(labels: NextMarkdownLabels): Components {
  return {
    // Plain-text display only: never navigate, never emit `href`.
    a: ({ children }) => <span className="nx-md-link-text">{children}</span>,
    // Never emit `<img>` or initiate remote/tracking asset loads.
    img: ({ alt }) => {
      const text = typeof alt === 'string' ? alt.trim() : '';
      return text ? <span className="nx-md-image-text">[{text}]</span> : null;
    },
    h1: ({ children }) => <h1 className="nx-md-h nx-md-h1">{children}</h1>,
    h2: ({ children }) => <h2 className="nx-md-h nx-md-h2">{children}</h2>,
    h3: ({ children }) => <h3 className="nx-md-h nx-md-h3">{children}</h3>,
    h4: ({ children }) => <h4 className="nx-md-h nx-md-h4">{children}</h4>,
    h5: ({ children }) => <h5 className="nx-md-h nx-md-h5">{children}</h5>,
    h6: ({ children }) => <h6 className="nx-md-h nx-md-h6">{children}</h6>,
    p: ({ children }) => <p className="nx-md-p">{children}</p>,
    blockquote: ({ children }) => <blockquote className="nx-md-quote">{children}</blockquote>,
    ul: ({ children }) => <ul className="nx-md-list">{children}</ul>,
    ol: ({ children, start }) => (
      <ol className="nx-md-list" start={start}>
        {children}
      </ol>
    ),
    hr: () => <hr className="nx-md-hr" />,
    table: ({ children }) => (
      <div className="nx-md-table-wrap nx-scroll">
        <table className="nx-md-table">{children}</table>
      </div>
    ),
    input: ({ checked, type }) =>
      type === 'checkbox' ? (
        <input type="checkbox" checked={Boolean(checked)} disabled readOnly />
      ) : null,
    code: ({ className, children }) => (
      <code className={className ? `nx-md-inline-code ${className}` : 'nx-md-inline-code'}>
        {children}
      </code>
    ),
    pre: ({ children }) => {
      const child = isValidElement<{ className?: string; children?: ReactNode }>(children)
        ? children
        : null;
      const rawLang =
        typeof child?.props.className === 'string'
          ? (child.props.className.match(/(?:^|\s)language-([^\s]+)/)?.[1] ?? '')
          : '';
      const lang = SAFE_LANG_RE.test(rawLang) ? rawLang : null;
      const code = extractText(child?.props.children ?? children).replace(/\n$/, '');
      return <CodeBlock code={code} lang={lang} labels={labels} />;
    },
  };
}

/**
 * Pure-display Markdown renderer for Next Desktop using `react-markdown`.
 * Avoids StyleX and heavy highlighters/math/diagram runtimes so `LODY_NEXT=1`
 * can lazy-load this module cleanly without `stylex.vite()`. All visible copy
 * comes from `labels`. Raw HTML stays escaped, images never fetch, links never
 * navigate, and oversized or table-heavy input falls back to plain text.
 */
export const NextMarkdown = memo(function NextMarkdown({
  text,
  labels,
  maxChars = NEXT_MARKDOWN_MAX_CHARS,
}: NextMarkdownProps) {
  const safe = withinBudget(text, maxChars);
  const components = useMemo(
    () => buildComponents(labels),
    [labels.copy, labels.copied, labels.failed]
  );
  if (!safe) {
    return <span className="nx-md-plain">{text}</span>;
  }
  return (
    <div className="nx-md">
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        disallowedElements={[...DISALLOWED_ELEMENTS]}
        urlTransform={() => ''}
        components={components}
      >
        {text}
      </Markdown>
    </div>
  );
});

export default NextMarkdown;
