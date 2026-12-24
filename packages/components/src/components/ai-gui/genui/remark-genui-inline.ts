/**
 * Remark plugin for inline catalog tags: catalog tags written directly in
 * ordinary markdown (inside a table cell or a sentence) map to the same
 * GENUI_CATALOG renderer as fenced surfaces — literal props and static
 * children only, no state, no runtime expressions, no events. Anything else
 * stays an html node and follows the renderer's normal (non-raw-HTML) handling.
 *
 * Three shapes are recognized:
 * 1. Self-closing leaf tags: `<Icon ... />`, `<Progress value={75} />`
 * 2. Leaf tag pairs wrapping plain text: `<Badge tone="success">text</Badge>`
 * 3. Static visual subtrees: `<Mock ...>...</Mock>` and `<svg ...>...</svg>`,
 *    including CommonMark autolink recovery for namespaced children (`<Mock:Row>`).
 *
 * Streaming commits only when the closing tag closes: an unterminated tag or
 * unclosed container never mounts.
 */
import { parseView, type UiElement, type UiNode, type UiValue } from '@lody/genui';
import type { Plugin } from 'unified';
import { GENUI_INLINE_CONTAINER_SUBTREES, GENUI_INLINE_LEAF_TAGS } from './genui-catalog.js';

export interface InlineGenuiTree {
  tag: string;
  props: Record<string, unknown>;
  children?: (string | InlineGenuiTree)[];
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
  data?: Record<string, unknown>;
}

const NAMESPACED_AUTOLINK = /^[A-Za-z][A-Za-z0-9-]*:[A-Za-z0-9._-]+(\/)?$/;

function singleRootElement(node: UiNode): UiElement | undefined {
  if (node.kind !== 'element' || node.tag !== '#fragment') return undefined;
  const elements = node.children.filter((child) => child.kind === 'element');
  if (elements.length !== 1) return undefined;
  const only = elements[0];
  return only.kind === 'element' ? only : undefined;
}

/**
 * Extract a static primitive literal from a JSX attribute value. Accepts plain
 * string/boolean literals as well as JSX numeric/boolean/null literals like
 * `w={120}` or `lastShort={false}`, while refusing identifiers and expressions.
 */
function extractStaticLiteral(value: UiValue): { ok: true; value: unknown } | { ok: false } {
  if (value.kind === 'literal') return { ok: true, value: value.value };
  const ast = value.node as {
    type?: string;
    value?: unknown;
    operator?: string;
    argument?: { type?: string; value?: unknown };
  };
  if (
    ast.type === 'Literal' &&
    (typeof ast.value === 'string' ||
      typeof ast.value === 'number' ||
      typeof ast.value === 'boolean' ||
      ast.value === null)
  ) {
    return { ok: true, value: ast.value };
  }
  if (
    ast.type === 'UnaryExpression' &&
    ast.operator === '-' &&
    ast.argument?.type === 'Literal' &&
    typeof ast.argument.value === 'number'
  ) {
    return { ok: true, value: -ast.argument.value };
  }
  return { ok: false };
}

function staticProps(element: UiElement): Record<string, unknown> | undefined {
  const props: Record<string, unknown> = {};
  for (const prop of element.props) {
    if (prop.spread) return undefined;
    const literal = extractStaticLiteral(prop.value);
    if (!literal.ok) return undefined;
    props[prop.name] = literal.value;
  }
  return props;
}

function tryParseLeaf(
  source: string
): { tag: string; props: Record<string, unknown> } | undefined {
  let element: UiElement | undefined;
  try {
    element = singleRootElement(parseView(source));
  } catch {
    element = undefined;
  }
  if (!element || !GENUI_INLINE_LEAF_TAGS.has(element.tag)) return undefined;
  if (element.children.some((child) => child.kind === 'element')) return undefined;
  const props = staticProps(element);
  return props ? { tag: element.tag, props } : undefined;
}

function buildStaticTree(
  element: UiElement,
  allowedDescendants: ReadonlySet<string>,
  isRoot: boolean
): InlineGenuiTree | undefined {
  if (!isRoot && !allowedDescendants.has(element.tag)) return undefined;
  const props = staticProps(element);
  if (!props) return undefined;
  const children: (string | InlineGenuiTree)[] = [];
  for (const child of element.children) {
    if (child.kind === 'text') {
      let text = '';
      for (const part of child.parts) {
        if (typeof part !== 'string') return undefined;
        text += part;
      }
      if (text.length > 0) children.push(text);
    } else {
      const sub = buildStaticTree(child, allowedDescendants, false);
      if (!sub) return undefined;
      children.push(sub);
    }
  }
  return children.length > 0 ? { tag: element.tag, props, children } : { tag: element.tag, props };
}

function tryParseContainer(source: string): InlineGenuiTree | undefined {
  let element: UiElement | undefined;
  try {
    element = singleRootElement(parseView(source));
  } catch {
    element = undefined;
  }
  if (!element) return undefined;
  const allowed = GENUI_INLINE_CONTAINER_SUBTREES[element.tag];
  if (!allowed) return undefined;
  return buildStaticTree(element, allowed, true);
}

function rewriteLeaf(node: MdastNode, tag: string, props: Record<string, unknown>): void {
  node.type = 'genuiInline';
  node.value = undefined;
  node.children = [];
  node.data = {
    hName: 'genui-inline',
    hProperties: { dataGenuiTag: tag, dataGenuiProps: JSON.stringify(props) },
  };
}

function rewriteTree(node: MdastNode, tree: InlineGenuiTree): void {
  node.type = 'genuiInline';
  node.value = undefined;
  node.children = [];
  node.data = {
    hName: 'genui-inline',
    hProperties: { dataGenuiTag: tree.tag, dataGenuiTree: JSON.stringify(tree) },
  };
}

function openTagNameOf(node: MdastNode): { name: string; selfClosing: boolean } | undefined {
  if (node.type !== 'html' || typeof node.value !== 'string') return undefined;
  const trimmed = node.value.trim();
  const match = /^<([A-Za-z][\w-]*)(?=[\s/>])/.exec(trimmed);
  if (!match) return undefined;
  return { name: match[1], selfClosing: /\/>\s*$/.test(trimmed) };
}

function closeTagOf(node: MdastNode): string | undefined {
  const match = node.type === 'html' ? node.value?.trim().match(/^<\/([a-zA-Z][\w-]*)\s*>$/) : null;
  return match?.[1];
}

/**
 * Reconstruct raw JSX inside an inline `<Mock>` or `<svg>` span. CommonMark
 * parses angle-bracketed namespaced tags without attributes (such as `<Mock:Row>`)
 * as URI autolinks; recover those verbatim while rejecting real markdown links.
 */
function reconstructRawSpan(nodes: MdastNode[]): string | undefined {
  let out = '';
  for (const node of nodes) {
    if ((node.type === 'html' || node.type === 'text') && typeof node.value === 'string') {
      out += node.value;
      continue;
    }
    if (
      node.type === 'link' &&
      typeof node.url === 'string' &&
      NAMESPACED_AUTOLINK.test(node.url) &&
      node.children?.length === 1 &&
      node.children[0].type === 'text' &&
      node.children[0].value === node.url
    ) {
      out += `<${node.url}>`;
      continue;
    }
    return undefined;
  }
  return out;
}

const CODEX_AUTOMATION =
  /\uE200genui\uE202\s*\{\s*"display_automation"\s*:\s*\{\s*"automation_id"\s*:\s*"[\w-]+"\s*\}\s*\}\s*\uE201/u;

function processChildren(node: MdastNode): void {
  const children = node.children;
  if (!children) return;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.type === 'text' && child.value?.includes('\uE200genui\uE202')) {
      const parts = child.value.split(CODEX_AUTOMATION);
      if (parts.length === 1) continue;
      const replacement: MdastNode[] = [];
      for (const [index, value] of parts.entries()) {
        if (index > 0) {
          replacement.push({ type: 'codexAutomation', data: { hName: 'codex-automation' } });
        }
        if (value) replacement.push({ type: 'text', value });
      }
      children.splice(i, 1, ...replacement);
      i += replacement.length - 1;
      continue;
    }
    if (child.type !== 'html' || typeof child.value !== 'string') {
      walk(child);
      continue;
    }

    // 1. Self-contained container (e.g. single HTML block `<svg>...</svg>` or `<Mock>...</Mock>`)
    const wholeContainer = tryParseContainer(child.value);
    if (wholeContainer) {
      rewriteTree(child, wholeContainer);
      continue;
    }

    // 2. Self-closing leaf tag (`<Icon ... />`, `<Progress value={75} />`)
    const selfClosedLeaf = tryParseLeaf(child.value);
    if (selfClosedLeaf) {
      rewriteLeaf(child, selfClosedLeaf.tag, selfClosedLeaf.props);
      continue;
    }

    const openInfo = openTagNameOf(child);
    if (!openInfo || openInfo.selfClosing) continue;

    // 3. Multi-sibling container span (`<Mock ...>...</Mock>` or `<svg ...>...</svg>`)
    if (GENUI_INLINE_CONTAINER_SUBTREES[openInfo.name]) {
      let depth = 1;
      for (let j = i + 1; j < children.length; j++) {
        const sibling = children[j];
        const nestedOpen = openTagNameOf(sibling);
        if (nestedOpen && !nestedOpen.selfClosing && nestedOpen.name === openInfo.name) {
          depth += 1;
        } else if (closeTagOf(sibling) === openInfo.name) {
          depth -= 1;
          if (depth === 0) {
            const raw = reconstructRawSpan(children.slice(i, j + 1));
            const parsed = raw ? tryParseContainer(raw) : undefined;
            if (parsed) {
              rewriteTree(child, parsed);
              children.splice(i + 1, j - i);
            }
            break;
          }
        }
      }
      continue;
    }

    // 4. Leaf tag pair wrapping plain text (`<Badge tone="success">running</Badge>`)
    const openLeaf = tryParseLeaf(child.value.replace(/>\s*$/, '/>'));
    if (!openLeaf) continue;
    for (let j = i + 1; j < children.length; j++) {
      const sibling = children[j];
      if (closeTagOf(sibling) === openLeaf.tag) {
        const inner = children.slice(i + 1, j);
        if (inner.length > 0 && inner.every((part) => part.type === 'text')) {
          rewriteLeaf(child, openLeaf.tag, {
            ...openLeaf.props,
            children: inner.map((part) => part.value).join(''),
          });
          children.splice(i + 1, j - i);
          break;
        }
      }
      if (sibling.type === 'html') break;
    }
  }
}

function walk(node: MdastNode): void {
  if (node.type === 'html' && typeof node.value === 'string') {
    const container = tryParseContainer(node.value);
    if (container) {
      rewriteTree(node, container);
      return;
    }
    const leaf = tryParseLeaf(node.value);
    if (leaf) {
      rewriteLeaf(node, leaf.tag, leaf.props);
      return;
    }
  }
  processChildren(node);
}

export const remarkGenuiInline: Plugin = () => {
  return (tree) => {
    walk(tree as unknown as MdastNode);
  };
};
