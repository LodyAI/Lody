/**
 * Remark plugin that repairs CommonMark CJK strong (`**...**`) delimiters left
 * unparsed by micromark.
 *
 * Under CommonMark's flanking rules, a closing `**` preceded by punctuation
 * (`）`, `)`, `”`, `」`, `…`, `` ` ``) and immediately followed by a CJK
 * character (e.g. `一个**轮次（Round）**指一次`, `**자동화(Automations)**를`,
 * `**\`Enter\`**를`) is not considered right-flanking and stays as literal
 * `**` text. This plugin pairs those unmatched `**` markers across contiguous
 * inline phrasing nodes without touching code blocks, inline code contents,
 * expressions, or spaced `**` operators.
 */

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
};

const SKIP_TYPES = new Set([
  'code',
  'inlineCode',
  'html',
  'yaml',
  'toml',
  'mdxFlowExpression',
  'mdxTextExpression',
  'mdxjsEsm',
]);

const INLINE_PHRASING_TYPES = new Set([
  'text',
  'inlineCode',
  'link',
  'emphasis',
  'delete',
  'strong',
  'mdxJsxTextElement',
  'image',
]);

type Token =
  | { kind: 'marker' }
  | { kind: 'node'; node: MdastNode }
  | { kind: 'break'; node: MdastNode };

function splitTextMarkers(value: string): Token[] {
  const tokens: Token[] = [];
  let cursor = 0;
  let i = 0;

  while (i < value.length) {
    if (
      value[i] === '*' &&
      value[i + 1] === '*' &&
      value[i + 2] !== '*' &&
      (i === 0 || (value[i - 1] !== '*' && value[i - 1] !== '\\'))
    ) {
      if (i > cursor) {
        tokens.push({ kind: 'node', node: { type: 'text', value: value.slice(cursor, i) } });
      }
      tokens.push({ kind: 'marker' });
      i += 2;
      cursor = i;
      continue;
    }
    i++;
  }

  if (cursor < value.length) {
    tokens.push({ kind: 'node', node: { type: 'text', value: value.slice(cursor) } });
  }

  return tokens;
}

function canOpenStrong(tokens: Token[], markerIdx: number): boolean {
  const next = tokens[markerIdx + 1];
  if (!next || next.kind !== 'node') return false;
  if (next.node.type === 'text' && /^\s/u.test(next.node.value ?? '')) return false;
  return true;
}

function canCloseStrong(tokens: Token[], openIdx: number, closeIdx: number): boolean {
  if (closeIdx <= openIdx + 1) return false;
  const prev = tokens[closeIdx - 1];
  if (!prev || prev.kind !== 'node') return false;
  if (prev.node.type === 'text' && /\s$/u.test(prev.node.value ?? '')) return false;
  return true;
}

function appendNode(target: MdastNode[], node: MdastNode): void {
  const last = target[target.length - 1];
  if (node.type === 'text' && last?.type === 'text') {
    last.value = (last.value ?? '') + (node.value ?? '');
    return;
  }
  target.push(node);
}

function repairChildren(children: MdastNode[]): MdastNode[] {
  const hasCandidate = children.some(
    (child) =>
      child.type === 'text' && typeof child.value === 'string' && child.value.includes('**')
  );
  if (!hasCandidate) return children;

  const tokens: Token[] = [];
  for (const child of children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      tokens.push(...splitTextMarkers(child.value));
    } else if (INLINE_PHRASING_TYPES.has(child.type)) {
      tokens.push({ kind: 'node', node: child });
    } else {
      tokens.push({ kind: 'break', node: child });
    }
  }

  const out: MdastNode[] = [];
  let openIdx = -1;

  const flushOpenAsLiteral = (endIdx: number) => {
    if (openIdx === -1) return;
    appendNode(out, { type: 'text', value: '**' });
    for (let j = openIdx + 1; j < endIdx; j++) {
      const tok = tokens[j]!;
      if (tok.kind === 'marker') appendNode(out, { type: 'text', value: '**' });
      else appendNode(out, tok.node);
    }
    openIdx = -1;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;

    if (tok.kind === 'break') {
      flushOpenAsLiteral(i);
      out.push(tok.node);
      continue;
    }

    if (tok.kind === 'marker') {
      if (openIdx === -1) {
        if (canOpenStrong(tokens, i)) {
          openIdx = i;
        } else {
          appendNode(out, { type: 'text', value: '**' });
        }
      } else if (canCloseStrong(tokens, openIdx, i)) {
        const inner: MdastNode[] = [];
        for (let j = openIdx + 1; j < i; j++) {
          const innerTok = tokens[j]!;
          if (innerTok.kind === 'node') appendNode(inner, innerTok.node);
          else if (innerTok.kind === 'marker') appendNode(inner, { type: 'text', value: '**' });
        }
        out.push({ type: 'strong', children: inner });
        openIdx = -1;
      } else {
        // Not a valid closer; flush previous opener and try opening here instead.
        flushOpenAsLiteral(i);
        if (canOpenStrong(tokens, i)) {
          openIdx = i;
        } else {
          appendNode(out, { type: 'text', value: '**' });
        }
      }
      continue;
    }

    if (openIdx === -1) {
      appendNode(out, tok.node);
    }
  }

  flushOpenAsLiteral(tokens.length);
  return out;
}

export function remarkCjkEmphasis() {
  function visit(node: MdastNode): void {
    if (SKIP_TYPES.has(node.type) || !Array.isArray(node.children)) return;
    node.children = repairChildren(node.children);
    for (const child of node.children) {
      visit(child);
    }
  }
  return visit;
}
