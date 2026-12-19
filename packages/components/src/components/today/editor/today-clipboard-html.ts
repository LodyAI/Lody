import {
  TODAY_MENTION_CHAR,
  parseTodayTable,
  type TodayFragment,
  type TodayImageRef,
  type TodayMentionTarget,
  type TodayNodeId,
  type TodayOutline,
} from '@lody/shared';

/**
 * The `text/html` form of copied Today blocks, for rich-text editors outside
 * Lody (.agents/docs/today-rich-nodes.md §5): nested lists, to-dos as ☐/☑,
 * code as `<pre>`, tables as `<table>`, mentions as links, and images as
 * inline bytes or a link line. The structured payload rides along on the root
 * element, so a Today paste stays lossless when the clipboard only kept HTML.
 */

/** A copied fragment with the id of the node it came from (null when unknown). */
export type TodayCopyNode = {
  fragment: TodayFragment;
  id: TodayNodeId | null;
  children: TodayCopyNode[];
};

/** How one image is written: its bytes as a data URL, or a link line. */
export type TodayCopyImage =
  | { kind: 'data'; src: string }
  | { kind: 'link'; label: string; href: string | null };

export type TodayCopyHtmlOptions = {
  /** A mention's visible label and, when it has one, its address. */
  mention(mention: TodayMentionTarget): { label: string; href: string | null };
  image(node: TodayCopyNode, image: TodayImageRef): TodayCopyImage;
  /** The structured clipboard payload (JSON), embedded on the root element. */
  payload?: string;
};

/** The root attribute carrying the structured payload. */
const PAYLOAD_ATTRIBUTE = 'data-lody-today';

/** Pair extracted fragments with the ids of the nodes they came from. */
export function todayCopyNodes(
  outline: Pick<TodayOutline, 'childIds'>,
  ids: readonly (TodayNodeId | null)[],
  fragments: readonly TodayFragment[]
): TodayCopyNode[] {
  return fragments.map((fragment, index) => {
    const id = ids[index] ?? null;
    const childIds = id ? outline.childIds(id) : [];
    // Ids are only trusted when the shapes agree; a mismatch drops them.
    const children = childIds.length === fragment.children.length ? childIds : [];
    return { fragment, id, children: todayCopyNodes(outline, children, fragment.children) };
  });
}

/** Every copied node with an image, in document order. */
export function todayCopyImages(
  nodes: readonly TodayCopyNode[]
): { node: TodayCopyNode; image: TodayImageRef }[] {
  const out: { node: TodayCopyNode; image: TodayImageRef }[] = [];
  const walk = (list: readonly TodayCopyNode[]) => {
    for (const node of list) {
      if (node.fragment.image) out.push({ node, image: node.fragment.image });
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

/** Only images were copied: no node has text or a block, and at least one has an image. */
export function isTodayImageOnlyCopy(nodes: readonly TodayCopyNode[]): boolean {
  let images = 0;
  const walk = (list: readonly TodayCopyNode[]): boolean =>
    list.every((node) => {
      const { fragment } = node;
      if (fragment.block || fragment.text.replaceAll(TODAY_MENTION_CHAR, '').trim()) return false;
      if ((fragment.mentions?.length ?? 0) > 0) return false;
      if (fragment.image) images += 1;
      return walk(node.children);
    });
  return walk(nodes) && images > 0;
}

export function escapeTodayHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function richHtml(fragment: TodayFragment, options: TodayCopyHtmlOptions): string {
  const byStart = new Map((fragment.mentions ?? []).map((mention) => [mention.start, mention]));
  let out = '';
  let run = '';
  const flush = () => {
    out += escapeTodayHtml(run).replaceAll('\n', '<br>');
    run = '';
  };
  for (let index = 0; index < fragment.text.length; index += 1) {
    const char = fragment.text[index]!;
    if (char !== TODAY_MENTION_CHAR) {
      run += char;
      continue;
    }
    flush();
    const mention = byStart.get(index);
    // A placeholder without a target drops, as in the plain text.
    if (!mention?.kind) continue;
    const { label, href } = options.mention(mention);
    out += href
      ? `<a href="${escapeTodayHtml(href)}">${escapeTodayHtml(label)}</a>`
      : escapeTodayHtml(label);
  }
  flush();
  return out;
}

function imageHtml(node: TodayCopyNode, image: TodayImageRef, options: TodayCopyHtmlOptions) {
  const written = options.image(node, image);
  if (written.kind === 'link') {
    const label = escapeTodayHtml(written.label);
    return written.href ? `<a href="${escapeTodayHtml(written.href)}">${label}</a>` : label;
  }
  const alt = escapeTodayHtml(image.alt ?? '');
  const width = image.displayWidth ? ` width="${Math.round(image.displayWidth)}"` : '';
  return `<img src="${written.src}" alt="${alt}"${width}>`;
}

const CELL = 'border:1px solid #d0d7de;padding:4px 8px';

function blockHtml(fragment: TodayFragment): string {
  if (fragment.block?.kind === 'code') {
    const lang = fragment.block.lang.trim();
    const className = lang ? ` class="language-${escapeTodayHtml(lang)}"` : '';
    return `<pre style="white-space:pre;font-family:monospace"><code${className}>${escapeTodayHtml(fragment.text)}</code></pre>`;
  }
  const table = parseTodayTable(fragment.text);
  if (!table) return `<p>${escapeTodayHtml(fragment.text).replaceAll('\n', '<br>')}</p>`;
  const cell = (tag: 'th' | 'td', text: string, col: number) => {
    const align = table.align[col];
    const style = align ? `${CELL};text-align:${align}` : CELL;
    return `<${tag} style="${style}">${escapeTodayHtml(text)}</${tag}>`;
  };
  const head = table.header.map((text, col) => cell('th', text, col)).join('');
  const body = table.rows
    .map((row) => `<tr>${row.map((text, col) => cell('td', text, col)).join('')}</tr>`)
    .join('');
  return `<table style="border-collapse:collapse"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function listHtml(nodes: readonly TodayCopyNode[], options: TodayCopyHtmlOptions): string {
  let out = '';
  let open = false;
  for (const node of nodes) {
    const { fragment } = node;
    const children = node.children.length > 0 ? listHtml(node.children, options) : '';
    if (fragment.block) {
      if (open) out += '</ul>';
      open = false;
      out += blockHtml(fragment) + children;
      continue;
    }
    if (!open) out += '<ul>';
    open = true;
    const todo = fragment.todo ? (fragment.todo === 'done' ? '☑ ' : '☐ ') : '';
    const text = todo + richHtml(fragment, options);
    const image = fragment.image ? imageHtml(node, fragment.image, options) : '';
    out += `<li>${text}${text && image ? '<br>' : ''}${image}${children}</li>`;
  }
  if (open) out += '</ul>';
  return out;
}

export function serializeTodayCopyHtml(
  nodes: readonly TodayCopyNode[],
  options: TodayCopyHtmlOptions
): string {
  const payload =
    options.payload === undefined
      ? ''
      : ` ${PAYLOAD_ATTRIBUTE}="${escapeTodayHtml(options.payload)}"`;
  return `<meta charset="utf-8"><div${payload}>${listHtml(nodes, options)}</div>`;
}

/** The structured payload a Today copy embedded in its HTML, if any. */
export function readTodayCopyHtmlPayload(html: string): string | null {
  const match = /\sdata-lody-today="([^"]*)"/u.exec(html);
  if (!match) return null;
  return match[1]!
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}
