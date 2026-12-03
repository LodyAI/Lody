import type { CSSProperties } from 'react';

/* Shows a Mermaid diagram that `lib/remark-mermaid.ts` rendered to SVG at build
   time. The SVG comes from the site's own MDX, not from readers. Pele colors
   every diagram through `--pele-*` properties; mapping them to the Fumadocs
   tokens here makes one SVG follow light and dark without re-rendering, the
   same way the app's chat renderer maps them to its palette. */

const PELE_THEME = {
  '--pele-font': 'var(--lody-docs-font-sans)',
  '--pele-bg': 'var(--color-fd-card)',
  '--pele-fg': 'var(--color-fd-foreground)',
  '--pele-muted': 'var(--color-fd-muted-foreground)',
  '--pele-line': 'var(--color-fd-muted-foreground)',
  '--pele-surface': 'var(--color-fd-card)',
  '--pele-surface-alt': 'var(--color-fd-muted)',
  '--pele-border': 'var(--color-fd-border)',
  '--pele-accent': 'var(--color-fd-primary)',
  '--pele-critical': 'var(--color-fd-error)',
  '--pele-error': 'var(--color-fd-error)',
} as CSSProperties;

export function MermaidDiagram({ svg, title }: { svg: string; title?: string }) {
  return (
    <figure
      className="not-prose my-6 overflow-x-auto rounded-xl border border-fd-border bg-fd-card px-3 py-5 sm:px-5"
      style={PELE_THEME}
    >
      <div
        role="img"
        aria-label={title}
        className="mx-auto w-fit [&_svg]:h-auto [&_svg]:max-w-none"
        // Build-time output of the site's own MDX; see lib/remark-mermaid.ts.
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      {title ? (
        <figcaption className="mt-3 text-center text-xs text-fd-muted-foreground">
          {title}
        </figcaption>
      ) : null}
    </figure>
  );
}
