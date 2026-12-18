import {
  TODAY_MENTION_CHAR,
  parseTodayPasteText,
  type TodayFragment,
  type TodayTodoState,
} from './today-outline';
import {
  isTodayTableStart,
  normalizeTodayCodeLang,
  parseTodayTable,
  serializeTodayTable,
  type TodayImageRef,
  type TodayNodeBlock,
} from './today-rich-node';

/**
 * Markdown import and export for Today (.agents/docs/today-rich-nodes.md §5).
 * The Rust port (`lody_client::today::markdown`) must produce the same
 * fragments for every fixture in `packages/shared/tests/fixtures/today-markdown`.
 */

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([^`]*)$/;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)\s*$/;
const RULE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const LIST_ITEM = /^(\s*)(?:[-*+•]|\d{1,9}[.)])\s+(.*)$/;
const TASK = /^\[([ xX])\]\s+/;
const QUOTE = /^(\s*)>\s?/;

function indentOf(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === ' ') width += 1;
    else if (char === '\t') width += 4;
    else break;
  }
  return width;
}

const MATH_FENCE = /^(\s*)\$\$\s*$/;

/**
 * Input is parsed as Markdown when it has a code fence, a GFM table or a `$$`
 * block, two or more ATX headings, or one heading plus a list item or quote;
 * otherwise as lines. One `# comment` line alone (shell, Python) stays text.
 */
export function looksLikeTodayMarkdown(input: string): boolean {
  const lines = input.replace(/\r\n?/g, '\n').split('\n');
  let headings = 0;
  let listOrQuote = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (FENCE.test(line) || MATH_FENCE.test(line) || isTodayTableStart(lines, index)) return true;
    if (/^ {0,3}#{1,6}[ \t]+\S/.test(line)) headings += 1;
    else if (LIST_ITEM.test(line) || /^\s*>/.test(line)) listOrQuote = true;
  }
  return headings >= 2 || (headings === 1 && listOrQuote);
}

/** Inline Markdown markers removed; the text itself kept (§5). */
export function stripTodayInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, alt: string, url: string) =>
      alt ? `${alt} (${url})` : url
    )
    .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, label: string, url: string) =>
      label === url ? url : `${label} (${url})`
    )
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1')
    .replace(/(^|[^\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w_])_(?=\S)([^_]+?)(?<=\S)_(?![\w_])/g, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1');
}

type Container = { fragment: TodayFragment | null; children: TodayFragment[] };

/** Parse Markdown into outline fragments: headings nest by level, code and tables become blocks. */
export function parseTodayMarkdown(input: string): TodayFragment[] {
  const lines = input
    .replace(/\r\n?/g, '\n')
    .replaceAll(TODAY_MENTION_CHAR, '')
    .split('\n')
    .map((line) => {
      // Blockquote markers go; their content is parsed like any other.
      let current = line;
      while (QUOTE.test(current)) current = current.replace(QUOTE, '$1');
      return current;
    });

  const roots: TodayFragment[] = [];
  /** Open headings, shallowest first. */
  const headings: { level: number; fragment: TodayFragment }[] = [];
  /** Open list items under the current heading, by indentation. */
  let items: { indent: number; fragment: TodayFragment }[] = [];

  const headingContainer = (): Container => {
    const top = headings.at(-1);
    return top
      ? { fragment: top.fragment, children: top.fragment.children }
      : { fragment: null, children: roots };
  };
  /** Where a block at `indent` goes: under the deepest list item indented less, else the heading. */
  const containerFor = (indent: number): TodayFragment[] => {
    while (items.length && items.at(-1)!.indent >= indent) items.pop();
    return items.at(-1)?.fragment.children ?? headingContainer().children;
  };
  const leaf = (
    text: string,
    extra: { todo?: TodayTodoState; block?: TodayNodeBlock } = {}
  ): TodayFragment => ({ text, ...extra, children: [] });

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    const indent = indentOf(line);

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[2]!;
      const body: string[] = [];
      let end = index + 1;
      while (end < lines.length) {
        const candidate = lines[end]!.trim();
        if (candidate.startsWith(marker[0]!.repeat(marker.length)) && /^[`~]+$/.test(candidate)) {
          break;
        }
        const raw = lines[end]!;
        body.push(raw.slice(Math.min(indent, indentOf(raw))));
        end += 1;
      }
      containerFor(indent).push(
        leaf(body.join('\n'), { block: { kind: 'code', lang: normalizeTodayCodeLang(fence[3]) } })
      );
      index = end;
      continue;
    }

    if (MATH_FENCE.test(line)) {
      const body: string[] = [];
      let end = index + 1;
      while (end < lines.length && !MATH_FENCE.test(lines[end]!)) {
        body.push(lines[end]!.slice(Math.min(indent, indentOf(lines[end]!))));
        end += 1;
      }
      containerFor(indent).push(leaf(body.join('\n'), { block: { kind: 'code', lang: 'math' } }));
      index = end;
      continue;
    }

    const heading = indent < 4 ? ATX_HEADING.exec(line) : null;
    const setext =
      !heading &&
      !LIST_ITEM.test(line) &&
      !RULE.test(line) &&
      index + 1 < lines.length &&
      SETEXT_UNDERLINE.exec(lines[index + 1]!);
    if (heading || setext) {
      const level = heading ? heading[1]!.length : setext && setext[1]!.startsWith('=') ? 1 : 2;
      const text = stripTodayInlineMarkdown(heading ? (heading[2] ?? '') : line.trim());
      while (headings.length && headings.at(-1)!.level >= level) headings.pop();
      items = [];
      const fragment = leaf(text);
      headingContainer().children.push(fragment);
      headings.push({ level, fragment });
      if (setext) index += 1;
      continue;
    }

    if (RULE.test(line)) continue;

    if (isTodayTableStart(lines, index)) {
      const block: string[] = [];
      let end = index;
      while (end < lines.length && lines[end]!.includes('|') && lines[end]!.trim()) {
        block.push(lines[end]!);
        end += 1;
      }
      const table = parseTodayTable(block.join('\n'))!;
      table.header = table.header.map(stripTodayInlineMarkdown);
      table.rows = table.rows.map((row) => row.map(stripTodayInlineMarkdown));
      containerFor(indent).push(leaf(serializeTodayTable(table), { block: { kind: 'table' } }));
      index = end - 1;
      continue;
    }

    const item = LIST_ITEM.exec(line);
    if (item) {
      let text = item[2]!;
      const task = TASK.exec(text);
      if (task) text = text.slice(task[0].length);
      const fragment = leaf(
        stripTodayInlineMarkdown(text),
        task ? { todo: task[1] === ' ' ? 'todo' : 'done' } : {}
      );
      containerFor(indent).push(fragment);
      items.push({ indent, fragment });
      // Lazy continuation lines join the item.
      while (
        index + 1 < lines.length &&
        lines[index + 1]!.trim() &&
        indentOf(lines[index + 1]!) > indent &&
        !startsBlock(lines, index + 1)
      ) {
        index += 1;
        fragment.text += `\n${stripTodayInlineMarkdown(lines[index]!.trim())}`;
      }
      continue;
    }

    // A paragraph: consecutive plain lines, one node.
    const paragraph = [line.trim()];
    while (index + 1 < lines.length && lines[index + 1]!.trim() && !startsBlock(lines, index + 1)) {
      index += 1;
      paragraph.push(lines[index]!.trim());
    }
    const container =
      indent > 0 ? containerFor(indent) : ((items = []), headingContainer().children);
    container.push(leaf(stripTodayInlineMarkdown(paragraph.join('\n'))));
  }
  return roots;
}

function startsBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index]!;
  return (
    FENCE.test(line) ||
    MATH_FENCE.test(line) ||
    ATX_HEADING.test(line) ||
    RULE.test(line) ||
    LIST_ITEM.test(line) ||
    SETEXT_UNDERLINE.test(line) ||
    isTodayTableStart(lines, index)
  );
}

/** Pasted text → fragments: Markdown when it looks like Markdown, else today's line rule. */
export function parseTodayPaste(input: string): TodayFragment[] {
  return looksLikeTodayMarkdown(input) ? parseTodayMarkdown(input) : parseTodayPasteText(input);
}

/**
 * The Markdown body lines of one node, without its list marker (§5 export):
 * code as a fence, tables as stored GFM, images as `![alt](url)` after the text.
 * `imageUrl` maps an image to the address written for it; `imageLine`, when
 * given, writes the whole image line instead (the clipboard's link line).
 */
export function todayNodeMarkdownLines(
  node: { text: string; block?: TodayNodeBlock; image?: TodayImageRef },
  imageUrl?: (image: TodayImageRef) => string,
  imageLine?: (image: TodayImageRef) => string
): string[] {
  const lines: string[] = [];
  if (node.block?.kind === 'code' && node.block.lang === 'math') {
    lines.push('$$', ...node.text.split('\n'), '$$');
  } else if (node.block?.kind === 'code') {
    const longest = Math.max(2, ...(node.text.match(/`+/g) ?? []).map((run) => run.length));
    const fence = '`'.repeat(longest + 1);
    lines.push(`${fence}${node.block.lang}`, ...node.text.split('\n'), fence);
  } else if (node.block?.kind === 'table') {
    const table = parseTodayTable(node.text);
    lines.push(...(table ? serializeTodayTable(table) : node.text).split('\n'));
  } else if (node.text) {
    lines.push(...node.text.split('\n'));
  }
  if (node.image && imageLine) {
    lines.push(imageLine(node.image));
  } else if (node.image && imageUrl) {
    lines.push(`![${(node.image.alt ?? '').replace(/[[\]]/g, '')}](${imageUrl(node.image)})`);
  }
  return lines;
}
