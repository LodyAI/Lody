import images from '../scripts/article-images.json';

// The articles embed literal JSX <img> elements. They bypass the Markdown
// image component, so handle them once in the compiler, before prerendering.
type MdxNode = {
  type: string;
  name?: string;
  attributes?: { type: string; name?: string; value?: unknown }[];
  children?: MdxNode[];
};

const assets: Record<string, { width: number; height: number; src?: string }> = images;

export function remarkArticleImages() {
  function visit(node: MdxNode): void {
    if (node.name === 'img' && node.attributes) {
      const attrs = node.attributes;
      const src = attrs.find((attr) => attr.name === 'src');
      if (!src || typeof src.value !== 'string') return;
      const image = assets[src.value];
      if (!image) return;
      const add = (name: string, value: string) => {
        if (!attrs.some((attr) => attr.name === name))
          attrs.push({ type: 'mdxJsxAttribute', name, value });
      };
      if (image.src) src.value = image.src;
      add('loading', 'lazy');
      add('decoding', 'async');
      if (!attrs.some((attr) => attr.name === 'width' || attr.name === 'height')) {
        add('width', String(image.width));
        add('height', String(image.height));
      }
    }
    node.children?.forEach(visit);
  }
  return visit;
}
