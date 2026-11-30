type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
};

const STANDALONE_BR_RE = /^<br\s*\/?>$/i;

/**
 * Converts standalone `<br>`, `<br/>`, and `<br />` HTML nodes into mdast
 * `break` nodes so line breaks inside GFM table cells and paragraphs render
 * as `<br>` elements even when raw HTML rendering (`allowHtml`) is disabled.
 */
export const remarkHtmlBr = () => (tree: unknown) => {
  const walk = (node: MdastNode) => {
    if (!node.children) return;
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i]!;
      if (child.type === 'html' && typeof child.value === 'string' && STANDALONE_BR_RE.test(child.value.trim())) {
        node.children[i] = { type: 'break' };
      } else {
        walk(child);
      }
    }
  };
  if (typeof tree === 'object' && tree !== null) {
    walk(tree as MdastNode);
  }
};
