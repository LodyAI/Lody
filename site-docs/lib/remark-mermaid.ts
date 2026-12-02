import { render } from 'pele';

/* Renders ```mermaid fences to SVG while MDX compiles, with the Pele renderer
   the app uses for chat diagrams. Pele's `render()` is synchronous and needs no
   DOM, so the diagram is part of the prerendered page and ships no renderer to
   the browser. Colors stay `--pele-*` custom properties that
   `components/mermaid-diagram.tsx` maps to the docs theme. A diagram Pele
   rejects fails the build instead of shipping a broken figure. An optional
   `title="…"` in the fence meta becomes the figure's accessible name. */

type Node = {
  type: string;
  lang?: string | null;
  meta?: string | null;
  value?: string;
  children?: Node[];
  [key: string]: unknown;
};

const RENDER_OPTIONS = {
  fontFamily:
    'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif',
  responsive: false,
  links: false,
  images: false,
} as const;

const titleOf = (meta: string | null | undefined) => /title="([^"]*)"/u.exec(meta ?? '')?.[1];

const attribute = (name: string, value: string) => ({ type: 'mdxJsxAttribute', name, value });

export function remarkMermaid() {
  return (tree: Node) => {
    const visit = (node: Node) => {
      node.children?.forEach((child, index) => {
        if (child.type === 'code' && child.lang === 'mermaid') {
          const { svg } = render(child.value ?? '', RENDER_OPTIONS);
          const title = titleOf(child.meta);
          node.children![index] = {
            type: 'mdxJsxFlowElement',
            name: 'MermaidDiagram',
            attributes: [attribute('svg', svg), ...(title ? [attribute('title', title)] : [])],
            children: [],
          };
          return;
        }
        visit(child);
      });
    };
    visit(tree);
  };
}
