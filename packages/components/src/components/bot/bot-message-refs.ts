/**
 * Pure parser for inline Bot file citations (`<ref_file ... />`) and snippet
 * citations (`<ref_snippet ...>...</ref_snippet>`) with basename disambiguation.
 */
export type BotMessageRefSegment =
  | { readonly kind: 'markdown'; readonly text: string }
  | {
      readonly kind: 'ref_file';
      readonly path: string;
      readonly lines?: string;
      readonly label?: string;
    }
  | {
      readonly kind: 'ref_snippet';
      readonly path: string;
      readonly lines?: string;
      readonly code: string;
    };

const REF_TAG_RE =
  /<ref_snippet\s+([^>]*?)>([\s\S]*?)<\/ref_snippet>|<ref_file\s+([^>]*?)\/?>(?:<\/ref_file>)?/gi;

const ATTR_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(raw)) !== null) {
    out[match[1]!.toLowerCase()] = (match[2] ?? match[3] ?? '').trim();
  }
  return out;
}

const basenameOf = (filePath: string): string => {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
};

const shortDisambiguatedPath = (filePath: string, depth: number): string => {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.slice(Math.max(0, parts.length - depth)).join('/');
};

export function parseBotMessageRefSegments(text: string): BotMessageRefSegment[] {
  if (!text.includes('<ref_file') && !text.includes('<ref_snippet')) {
    return [{ kind: 'markdown', text }];
  }
  const segments: BotMessageRefSegment[] = [];
  let cursor = 0;
  REF_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REF_TAG_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      segments.push({ kind: 'markdown', text: text.slice(cursor, match.index) });
    }
    if (match[1] !== undefined) {
      const attrs = parseAttrs(match[1]);
      const path = attrs.path || attrs.file || '';
      if (path) {
        segments.push({
          kind: 'ref_snippet',
          path,
          ...(attrs.lines || attrs.line ? { lines: attrs.lines || attrs.line } : {}),
          code: (match[2] ?? '').replace(/^\n+|\n+$/g, ''),
        });
      } else {
        segments.push({ kind: 'markdown', text: match[0] });
      }
    } else if (match[3] !== undefined) {
      const attrs = parseAttrs(match[3]);
      const path = attrs.path || attrs.file || '';
      if (path) {
        segments.push({
          kind: 'ref_file',
          path,
          ...(attrs.lines || attrs.line ? { lines: attrs.lines || attrs.line } : {}),
          ...(attrs.label ? { label: attrs.label } : {}),
        });
      } else {
        segments.push({ kind: 'markdown', text: match[0] });
      }
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    segments.push({ kind: 'markdown', text: text.slice(cursor) });
  }
  return segments;
}

export function buildRefDisplayLabels(
  segments: readonly BotMessageRefSegment[]
): Map<string, string> {
  const uniquePaths = new Set<string>();
  for (const seg of segments) {
    if (seg.kind === 'ref_file' || seg.kind === 'ref_snippet') uniquePaths.add(seg.path);
  }
  const byBase = new Map<string, string[]>();
  for (const p of uniquePaths) {
    const base = basenameOf(p);
    const list = byBase.get(base) ?? [];
    list.push(p);
    byBase.set(base, list);
  }
  const labels = new Map<string, string>();
  for (const p of uniquePaths) {
    const base = basenameOf(p);
    const siblings = byBase.get(base) ?? [p];
    if (siblings.length <= 1) {
      labels.set(p, base);
      continue;
    }
    let depth = 2;
    let candidate = shortDisambiguatedPath(p, depth);
    while (
      depth < 6 &&
      siblings.some((other) => other !== p && shortDisambiguatedPath(other, depth) === candidate)
    ) {
      depth += 1;
      candidate = shortDisambiguatedPath(p, depth);
    }
    labels.set(p, candidate);
  }
  return labels;
}
