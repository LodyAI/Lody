type TextReplacement = {
  start: number;
  end: number;
  value: string;
};

type MarkdownContainer =
  | { kind: 'blockquote' }
  | {
      kind: 'indent';
      size: number;
    };

type MarkdownFence = {
  containers: MarkdownContainer[];
  marker: '`' | '~';
  size: number;
};

type DisplayMathClose = {
  closeIndex: number;
  closeLineStart: number;
};

type InlineMathClose = {
  closeIndex: number;
  closeLineStart: number;
  body: string;
};

type InlineMathScanResult =
  | { kind: 'match'; match: InlineMathClose }
  | { kind: 'none'; failedUntil?: number };

const lineEndAfter = (value: string, start: number): number => {
  const newline = value.indexOf('\n', start);
  return newline === -1 ? value.length : newline + 1;
};

const lineContentEnd = (value: string, lineStart: number): number => {
  const newline = value.indexOf('\n', lineStart);
  const end = newline === -1 ? value.length : newline;
  return end > lineStart && value[end - 1] === '\r' ? end - 1 : end;
};

const indentedCodeLineEnd = (value: string, lineStart: number): number | null => {
  const contentEnd = lineContentEnd(value, lineStart);
  let column = 0;
  let cursor = lineStart;

  while (cursor < contentEnd) {
    if (value[cursor] === ' ') {
      column += 1;
    } else if (value[cursor] === '\t') {
      column += 4 - (column % 4);
    } else {
      return null;
    }

    cursor += 1;
    if (column >= 4) return lineEndAfter(value, lineStart);
  }

  return null;
};

const spacesEnd = (value: string, start: number, end: number, maximum: number): number => {
  let cursor = start;
  while (cursor < end && cursor - start < maximum && value[cursor] === ' ') cursor += 1;
  return cursor;
};

const listMarkerEnd = (value: string, start: number, end: number): number | null => {
  let cursor = start;
  const marker = value[cursor];

  if (marker === '-' || marker === '+' || marker === '*') {
    cursor += 1;
  } else {
    const digitStart = cursor;
    while (cursor < end && cursor - digitStart < 9 && /\d/.test(value[cursor])) cursor += 1;
    if (cursor === digitStart || (value[cursor] !== '.' && value[cursor] !== ')')) return null;
    cursor += 1;
  }

  if (value[cursor] !== ' ' && value[cursor] !== '\t') return null;

  const whitespaceStart = cursor;
  while (cursor < end && (value[cursor] === ' ' || value[cursor] === '\t')) cursor += 1;

  // CommonMark treats one to four spaces as list-marker padding. With five or
  // more, only the first belongs to the marker and the rest indent the content.
  return cursor - whitespaceStart <= 4 ? cursor : whitespaceStart + 1;
};

const isMarkdownBlockStart = (value: string, lineStart: number, position: number): boolean => {
  let cursor = lineStart;

  while (cursor < position) {
    cursor = spacesEnd(value, cursor, position, 3);
    if (cursor === position) return true;

    if (value[cursor] === '>') {
      cursor += 1;
      if (value[cursor] === ' ' || value[cursor] === '\t') cursor += 1;
      continue;
    }

    const markerEnd = listMarkerEnd(value, cursor, position);
    if (markerEnd != null && markerEnd <= position) {
      cursor = markerEnd;
      continue;
    }

    return false;
  }

  return cursor === position;
};

const markdownContinuationPrefix = (value: string, lineStart: number, position: number): string => {
  let cursor = lineStart;
  let prefix = '';

  while (cursor < position) {
    const spacesStart = cursor;
    cursor = spacesEnd(value, cursor, position, 3);
    prefix += value.slice(spacesStart, cursor);
    if (cursor === position) return prefix;

    if (value[cursor] === '>') {
      prefix += '>';
      cursor += 1;
      if (value[cursor] === ' ' || value[cursor] === '\t') {
        prefix += ' ';
        cursor += 1;
      }
      continue;
    }

    const markerEnd = listMarkerEnd(value, cursor, position);
    if (markerEnd != null && markerEnd <= position) {
      prefix += ' '.repeat(markerEnd - cursor);
      cursor = markerEnd;
      continue;
    }

    break;
  }

  return prefix;
};

const hasLineBreakAt = (value: string, index: number): boolean =>
  value[index] === '\n' || (value[index] === '\r' && value[index + 1] === '\n');

const markdownFenceAt = (value: string, lineStart: number): MarkdownFence | null => {
  const contentEnd = lineContentEnd(value, lineStart);
  let cursor = lineStart;
  const containers: MarkdownContainer[] = [];

  while (cursor < contentEnd) {
    const containerStart = cursor;
    cursor = spacesEnd(value, cursor, contentEnd, 3);

    if (value[cursor] === '>') {
      containers.push({ kind: 'blockquote' });
      cursor += 1;
      if (value[cursor] === ' ' || value[cursor] === '\t') cursor += 1;
      continue;
    }

    const markerEnd = listMarkerEnd(value, cursor, contentEnd);
    if (markerEnd != null) {
      containers.push({ kind: 'indent', size: markerEnd - containerStart });
      cursor = markerEnd;
      continue;
    }

    break;
  }

  const marker = value[cursor];
  if (marker !== '`' && marker !== '~') return null;

  let runEnd = cursor;
  while (runEnd < contentEnd && value[runEnd] === marker) runEnd += 1;
  const size = runEnd - cursor;
  if (size < 3) return null;

  // A backtick fence cannot contain another backtick in its info string.
  if (marker === '`' && value.slice(runEnd, contentEnd).includes('`')) return null;

  return { containers, marker, size };
};

const markdownContainerContentStart = (
  value: string,
  lineStart: number,
  contentEnd: number,
  containers: readonly MarkdownContainer[]
): number | null => {
  let cursor = lineStart;

  for (const container of containers) {
    if (container.kind === 'blockquote') {
      cursor = spacesEnd(value, cursor, contentEnd, 3);
      if (value[cursor] !== '>') return null;
      cursor += 1;
      if (value[cursor] === ' ' || value[cursor] === '\t') cursor += 1;
      continue;
    }

    for (let index = 0; index < container.size; index += 1) {
      if (value[cursor] !== ' ') return null;
      cursor += 1;
    }
  }

  return cursor;
};

const isClosingMarkdownFence = (
  value: string,
  lineStart: number,
  fence: MarkdownFence
): boolean => {
  const contentEnd = lineContentEnd(value, lineStart);
  const contentStart = markdownContainerContentStart(
    value,
    lineStart,
    contentEnd,
    fence.containers
  );
  if (contentStart == null) return false;
  let cursor = spacesEnd(value, contentStart, contentEnd, 3);

  const runStart = cursor;
  while (cursor < contentEnd && value[cursor] === fence.marker) cursor += 1;
  if (cursor - runStart < fence.size) return false;

  while (cursor < contentEnd && (value[cursor] === ' ' || value[cursor] === '\t')) {
    cursor += 1;
  }
  return cursor === contentEnd;
};

const fencedCodeEnd = (value: string, lineStart: number, fence: MarkdownFence): number => {
  let cursor = lineEndAfter(value, lineStart);

  while (cursor < value.length) {
    const nextLine = lineEndAfter(value, cursor);
    if (isClosingMarkdownFence(value, cursor, fence)) return nextLine;
    cursor = nextLine;
  }

  return value.length;
};

const backtickRunLength = (value: string, start: number): number => {
  let cursor = start;
  while (cursor < value.length && value[cursor] === '`') cursor += 1;
  return cursor - start;
};

const inlineCodeEnd = (value: string, start: number, size: number): number | null => {
  let cursor = start + size;

  while (cursor < value.length) {
    const next = value.indexOf('`', cursor);
    if (next === -1) return null;

    const nextSize = backtickRunLength(value, next);
    if (nextSize === size) return next + nextSize;
    cursor = next + nextSize;
  }

  return null;
};

const markdownLinkEnd = (value: string, start: number): number | null => {
  let depth = 0;
  let labelEnd: number | null = null;

  for (let cursor = start; cursor < value.length; cursor += 1) {
    if (value[cursor] === '\\') {
      cursor += 1;
      continue;
    }
    if (value[cursor] === '[') {
      depth += 1;
    } else if (value[cursor] === ']') {
      depth -= 1;
      if (depth === 0) {
        labelEnd = cursor + 1;
        break;
      }
    }
  }

  if (labelEnd == null) return null;

  const next = value[labelEnd];
  if (next === '[') {
    for (let cursor = labelEnd + 1; cursor < value.length; cursor += 1) {
      if (value[cursor] === '\\') {
        cursor += 1;
        continue;
      }
      if (value[cursor] === ']') return cursor + 1;
    }
    return null;
  }

  if (next !== '(') return null;

  depth = 0;
  for (let cursor = labelEnd; cursor < value.length; cursor += 1) {
    if (value[cursor] === '\\') {
      cursor += 1;
      continue;
    }
    if (value[cursor] === '(') {
      depth += 1;
    } else if (value[cursor] === ')') {
      depth -= 1;
      if (depth === 0) return cursor + 1;
    }
  }

  return null;
};

const slashRunLength = (value: string, start: number): number => {
  let cursor = start;
  while (cursor < value.length && value[cursor] === '\\') cursor += 1;
  return cursor - start;
};

const dollarRunLength = (value: string, start: number): number => {
  let cursor = start;
  while (cursor < value.length && value[cursor] === '$') cursor += 1;
  return cursor - start;
};

const maxDollarRun = (value: string): number => {
  let maxRun = 0;
  let currentRun = 0;

  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === '$') {
      currentRun += 1;
      if (currentRun > maxRun) maxRun = currentRun;
    } else {
      currentRun = 0;
    }
  }

  return maxRun;
};

const bareUrlEnd = (value: string, start: number): number | null => {
  if (value[start] === '<') {
    if (!value.startsWith('https://', start + 1) && !value.startsWith('http://', start + 1)) {
      return null;
    }
    let cursor = start + 1;
    while (cursor < value.length) {
      const char = value[cursor];
      if (char === '>') return cursor + 1;
      if (char === ' ' || char === '\t' || char === '\r' || char === '\n' || char === '<') {
        return null;
      }
      cursor += 1;
    }
    return null;
  }

  if (start > 0 && /[A-Za-z0-9]/.test(value[start - 1])) return null;
  if (!value.startsWith('https://', start) && !value.startsWith('http://', start)) return null;

  let cursor = start;
  let openParens = 0;
  while (cursor < value.length) {
    const char = value[cursor];
    if (
      char === ' ' ||
      char === '\t' ||
      char === '\r' ||
      char === '\n' ||
      char === '<' ||
      char === '>' ||
      char === '"' ||
      char === "'"
    ) {
      break;
    }
    if (char === '(') {
      openParens += 1;
    } else if (char === ')') {
      if (openParens === 0) break;
      openParens -= 1;
    }
    cursor += 1;
  }

  return cursor > start + 7 ? cursor : null;
};

const blockquoteDepthAt = (value: string, lineStart: number, limit: number): number => {
  let cursor = lineStart;
  let depth = 0;

  while (cursor < limit) {
    cursor = spacesEnd(value, cursor, limit, 3);
    if (cursor >= limit) break;

    if (value[cursor] === '>') {
      depth += 1;
      cursor += 1;
      if (value[cursor] === ' ' || value[cursor] === '\t') cursor += 1;
      continue;
    }

    const markerEnd = listMarkerEnd(value, cursor, limit);
    if (markerEnd != null && markerEnd <= limit) {
      cursor = markerEnd;
      continue;
    }

    break;
  }

  return depth;
};

const stripContinuationPrefix = (
  value: string,
  lineStart: number,
  contentEnd: number,
  maxBlockquotes: number
): number => {
  let cursor = lineStart;
  let strippedBlockquotes = 0;

  while (cursor < contentEnd && strippedBlockquotes < maxBlockquotes) {
    const afterSpaces = spacesEnd(value, cursor, contentEnd, 3);
    if (value[afterSpaces] !== '>') break;
    strippedBlockquotes += 1;
    cursor = afterSpaces + 1;
    if (value[cursor] === ' ' || value[cursor] === '\t') cursor += 1;
  }

  while (cursor < contentEnd && (value[cursor] === ' ' || value[cursor] === '\t')) {
    cursor += 1;
  }

  return cursor;
};

const isAtxHeading = (value: string, start: number, end: number): boolean => {
  let cursor = start;
  while (cursor < end && cursor - start < 6 && value[cursor] === '#') cursor += 1;
  if (cursor === start) return false;
  return cursor === end || value[cursor] === ' ' || value[cursor] === '\t';
};

const isThematicBreak = (value: string, start: number, end: number): boolean => {
  const marker = value[start];
  if (marker !== '-' && marker !== '*' && marker !== '_') return false;

  let count = 0;
  for (let cursor = start; cursor < end; cursor += 1) {
    const char = value[cursor];
    if (char === marker) {
      count += 1;
    } else if (char !== ' ' && char !== '\t') {
      return false;
    }
  }

  return count >= 3;
};

const isInlineMathBreakLine = (
  value: string,
  lineStart: number,
  maxBlockquotes: number
): boolean => {
  if (markdownFenceAt(value, lineStart) != null) return true;

  const contentEnd = lineContentEnd(value, lineStart);
  let cursor = lineStart;
  let strippedBlockquotes = 0;

  while (cursor < contentEnd && strippedBlockquotes < maxBlockquotes) {
    const afterSpaces = spacesEnd(value, cursor, contentEnd, 3);
    if (value[afterSpaces] !== '>') break;
    strippedBlockquotes += 1;
    cursor = afterSpaces + 1;
    if (value[cursor] === ' ' || value[cursor] === '\t') cursor += 1;
  }

  let blankCursor = cursor;
  while (blankCursor < contentEnd && (value[blankCursor] === ' ' || value[blankCursor] === '\t')) {
    blankCursor += 1;
  }
  if (blankCursor >= contentEnd) return true;

  cursor = spacesEnd(value, cursor, contentEnd, 3);
  const char = value[cursor];
  if (char === '>' || char === '|') return true;
  if (char === '$' && dollarRunLength(value, cursor) >= 2) return true;
  if (isAtxHeading(value, cursor, contentEnd)) return true;
  if (isThematicBreak(value, cursor, contentEnd)) return true;
  if (listMarkerEnd(value, cursor, contentEnd) != null) return true;

  return false;
};

const markdownContainersBefore = (
  value: string,
  lineStart: number,
  position: number
): MarkdownContainer[] => {
  let cursor = lineStart;
  const containers: MarkdownContainer[] = [];

  while (cursor < position) {
    const containerStart = cursor;
    cursor = spacesEnd(value, cursor, position, 3);
    if (cursor >= position) break;

    if (value[cursor] === '>') {
      containers.push({ kind: 'blockquote' });
      cursor += 1;
      if (value[cursor] === ' ' || value[cursor] === '\t') cursor += 1;
      continue;
    }

    const markerEnd = listMarkerEnd(value, cursor, position);
    if (markerEnd != null && markerEnd <= position) {
      containers.push({ kind: 'indent', size: markerEnd - containerStart });
      cursor = markerEnd;
      continue;
    }

    break;
  }

  return containers;
};

const isClosingDollarMathFence = (
  value: string,
  lineStart: number,
  containers: readonly MarkdownContainer[],
  minDollarSize: number
): boolean => {
  const contentEnd = lineContentEnd(value, lineStart);
  const contentStart = markdownContainerContentStart(value, lineStart, contentEnd, containers);
  if (contentStart == null) return false;

  let cursor = spacesEnd(value, contentStart, contentEnd, 3);
  const size = dollarRunLength(value, cursor);
  if (size < minDollarSize) return false;
  cursor += size;

  while (cursor < contentEnd && (value[cursor] === ' ' || value[cursor] === '\t')) {
    cursor += 1;
  }

  return cursor === contentEnd;
};

const skipExistingDollarMath = (
  value: string,
  start: number,
  lineStart: number,
  dollarSize: number
): number => {
  const contentEnd = lineContentEnd(value, lineStart);
  const isFlow =
    isMarkdownBlockStart(value, lineStart, start) &&
    value.slice(start + dollarSize, contentEnd).indexOf('$') === -1;

  if (isFlow) {
    const containers = markdownContainersBefore(value, lineStart, start);
    let cursor = lineEndAfter(value, lineStart);

    while (cursor < value.length) {
      const nextLine = lineEndAfter(value, cursor);
      if (isClosingDollarMathFence(value, cursor, containers, dollarSize)) return nextLine;
      cursor = nextLine;
    }

    return value.length;
  }

  const maxBlockquotes = blockquoteDepthAt(value, lineStart, start);
  let cursor = start + dollarSize;

  while (cursor < value.length) {
    const current = value[cursor];
    if (current === '\n') {
      const nextLine = cursor + 1;
      if (nextLine >= value.length || isInlineMathBreakLine(value, nextLine, maxBlockquotes)) {
        return start + dollarSize;
      }
      cursor = nextLine;
      continue;
    }

    if (current === '$') {
      const size = dollarRunLength(value, cursor);
      if (size === dollarSize) return cursor + size;
      cursor += size;
      continue;
    }

    cursor += 1;
  }

  return start + dollarSize;
};

const stripUnescapedTexComment = (line: string): string => {
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '\\') {
      index += 1;
      continue;
    }
    if (line[index] === '%') return line.slice(0, index);
  }
  return line;
};

const collapseInlineMathBody = (
  value: string,
  bodyStart: number,
  bodyEnd: number,
  openLineStart: number,
  maxBlockquotes: number
): string => {
  const raw = value.slice(bodyStart, bodyEnd);
  if (!raw.includes('\n')) return raw;

  const segments: string[] = [];
  let lineStart = openLineStart;
  let segmentStart = bodyStart;
  let isFirstLine = true;

  while (segmentStart <= bodyEnd) {
    const newline = value.indexOf('\n', segmentStart);
    const hasFollowingLine = newline !== -1 && newline < bodyEnd;
    const rawLineEnd = hasFollowingLine ? lineContentEnd(value, lineStart) : bodyEnd;
    const contentStart = isFirstLine
      ? segmentStart
      : stripContinuationPrefix(value, lineStart, rawLineEnd, maxBlockquotes);

    let segment = value.slice(contentStart, rawLineEnd);
    if (hasFollowingLine) {
      segment = stripUnescapedTexComment(segment).trimEnd();
    }

    if (segment) segments.push(segment);

    if (!hasFollowingLine) break;
    lineStart = newline + 1;
    segmentStart = lineStart;
    isFirstLine = false;
  }

  return segments.join(' ');
};

const formatInlineMathReplacement = (body: string): string => {
  const fence = '$'.repeat(Math.max(2, maxDollarRun(body) + 1));
  if (body.startsWith('$') || body.endsWith('$')) {
    return `${fence} ${body} ${fence}`;
  }
  return `${fence}${body}${fence}`;
};

const findDisplayMathClose = (
  value: string,
  openEnd: number,
  openLineStart: number
): DisplayMathClose | null => {
  let cursor = openEnd;
  let lineStart = openLineStart;

  while (cursor < value.length) {
    if (cursor === lineStart && markdownFenceAt(value, lineStart) != null) {
      return null;
    }

    const current = value[cursor];
    if (current === '\n') {
      cursor += 1;
      lineStart = cursor;
      continue;
    }

    if (current === '`') {
      const size = backtickRunLength(value, cursor);
      if (inlineCodeEnd(value, cursor, size) != null) return null;
      cursor += size;
      continue;
    }

    if (current === '\\') {
      const slashSize = slashRunLength(value, cursor);
      const delimiterIndex = cursor + slashSize - 1;
      const delimiterMarker = value[delimiterIndex + 1];
      if (slashSize % 2 === 1) {
        if (delimiterMarker === ']') {
          return { closeIndex: delimiterIndex, closeLineStart: lineStart };
        }
        if (delimiterMarker === '[') {
          return null;
        }
      }
      cursor += slashSize;
      continue;
    }

    cursor += 1;
  }

  return null;
};

const findParenInlineMathClose = (
  value: string,
  openEnd: number,
  openLineStart: number,
  maxBlockquotes: number
): InlineMathScanResult => {
  let cursor = openEnd;
  let lineStart = openLineStart;

  while (cursor < value.length) {
    const current = value[cursor];
    if (current === '\n') {
      const nextLine = cursor + 1;
      if (nextLine >= value.length || isInlineMathBreakLine(value, nextLine, maxBlockquotes)) {
        return { kind: 'none', failedUntil: nextLine };
      }
      cursor = nextLine;
      lineStart = nextLine;
      continue;
    }

    if (current === '`') {
      const size = backtickRunLength(value, cursor);
      if (inlineCodeEnd(value, cursor, size) != null) {
        return { kind: 'none', failedUntil: cursor };
      }
      cursor += size;
      continue;
    }

    if (current === '\\') {
      const slashSize = slashRunLength(value, cursor);
      const delimiterIndex = cursor + slashSize - 1;
      const delimiterMarker = value[delimiterIndex + 1];
      if (slashSize % 2 === 1) {
        if (delimiterMarker === ')') {
          const body = collapseInlineMathBody(
            value,
            openEnd,
            delimiterIndex,
            openLineStart,
            maxBlockquotes
          );
          if (!body.trim()) return { kind: 'none' };
          return {
            kind: 'match',
            match: { closeIndex: delimiterIndex, closeLineStart: lineStart, body },
          };
        }
        if (delimiterMarker === '(') {
          return { kind: 'none' };
        }
      }
      cursor += slashSize;
      continue;
    }

    cursor += 1;
  }

  return { kind: 'none', failedUntil: value.length };
};

const findDollarInlineMathClose = (
  value: string,
  openIndex: number,
  openLineStart: number,
  maxBlockquotes: number
): InlineMathScanResult => {
  let cursor = openIndex + 1;
  let lineStart = openLineStart;

  while (cursor < value.length) {
    const current = value[cursor];
    if (current === '\n') {
      const nextLine = cursor + 1;
      if (nextLine >= value.length || isInlineMathBreakLine(value, nextLine, maxBlockquotes)) {
        return { kind: 'none', failedUntil: nextLine };
      }
      cursor = nextLine;
      lineStart = nextLine;
      continue;
    }

    if (current === '`') {
      const size = backtickRunLength(value, cursor);
      if (inlineCodeEnd(value, cursor, size) != null) {
        return { kind: 'none', failedUntil: cursor };
      }
      cursor += size;
      continue;
    }

    if (current === '[') {
      const end = markdownLinkEnd(value, cursor);
      if (end != null && !value.slice(cursor, end).includes('\n\n')) {
        cursor = end;
        lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
        continue;
      }
    }

    if (current === '\\') {
      const slashSize = slashRunLength(value, cursor);
      const delimiterIndex = cursor + slashSize - 1;
      if (slashSize % 2 === 1 && value[delimiterIndex + 1] === '$') {
        cursor = delimiterIndex + 2;
        continue;
      }
      cursor += slashSize;
      continue;
    }

    if (current === '$') {
      const size = dollarRunLength(value, cursor);
      if (size >= 2) {
        return { kind: 'none', failedUntil: cursor };
      }

      const body = collapseInlineMathBody(
        value,
        openIndex + 1,
        cursor,
        openLineStart,
        maxBlockquotes
      );
      if (!body.trim()) return { kind: 'none' };
      return {
        kind: 'match',
        match: { closeIndex: cursor, closeLineStart: lineStart, body },
      };
    }

    cursor += 1;
  }

  return { kind: 'none', failedUntil: value.length };
};

/**
 * Normalizes TeX's display `\\[...\\]` delimiters — and, when inline math is
 * enabled, inline `\\(...\\)` and single-dollar `$...$` delimiters — to the
 * double-dollar form understood by remark-math (`singleDollarTextMath: false`).
 *
 * Running before Markdown parsing keeps inline formulas intact across
 * CommonMark/GFM emphasis (`*`, `_`), strikethrough (`~`), HTML-like angle
 * brackets (`<...>`), backslash escapes (`\\`, `\\{`, `\\$`), and autolink
 * passes, while preserving code spans/blocks, Markdown links, bare URLs, and
 * incomplete delimiters as literal text.
 */
export const normalizeTexMathDelimiters = (value: string, inlineMathEnabled = false): string => {
  // Only an opening display or enabled inline delimiter can produce a
  // replacement, so text without one is returned unchanged. The scanner below
  // walks the string character by character and a streaming turn re-runs it
  // over the whole accumulated answer on every delta.
  if (
    !value.includes('\\[') &&
    (!inlineMathEnabled || (!value.includes('\\(') && !value.includes('$')))
  ) {
    return value;
  }

  const replacements: TextReplacement[] = [];
  let cursor = 0;
  let lineStart = 0;
  let failedParenUntil = -1;
  let failedDollarUntil = -1;
  let noMoreDisplayClose = !value.includes('\\]');

  while (cursor < value.length) {
    if (cursor === lineStart) {
      const codeLineEnd = indentedCodeLineEnd(value, lineStart);
      if (codeLineEnd != null) {
        cursor = codeLineEnd;
        lineStart = cursor;
        continue;
      }

      const fence = markdownFenceAt(value, lineStart);
      if (fence) {
        cursor = fencedCodeEnd(value, lineStart, fence);
        lineStart = cursor;
        continue;
      }
    }

    const current = value[cursor];
    if (current === '\n') {
      cursor += 1;
      lineStart = cursor;
      continue;
    }

    if (current === '`') {
      const size = backtickRunLength(value, cursor);
      const end = inlineCodeEnd(value, cursor, size);
      if (end != null) {
        cursor = end;
        lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
        continue;
      }
      cursor += size;
      continue;
    }

    if (current === '[') {
      const end = markdownLinkEnd(value, cursor);
      if (end != null && !value.slice(cursor, end).includes('\n\n')) {
        cursor = end;
        lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
        continue;
      }
    }

    if (current === '<' || current === 'h') {
      const end = bareUrlEnd(value, cursor);
      if (end != null) {
        cursor = end;
        continue;
      }
    }

    if (current === '$') {
      const size = dollarRunLength(value, cursor);
      if (size >= 2) {
        cursor = skipExistingDollarMath(value, cursor, lineStart, size);
        lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
        continue;
      }

      if (inlineMathEnabled && cursor >= failedDollarUntil) {
        const result = findDollarInlineMathClose(
          value,
          cursor,
          lineStart,
          blockquoteDepthAt(value, lineStart, cursor)
        );
        if (result.kind === 'match') {
          replacements.push({
            start: cursor,
            end: result.match.closeIndex + 1,
            value: formatInlineMathReplacement(result.match.body),
          });
          cursor = result.match.closeIndex + 1;
          lineStart = result.match.closeLineStart;
          continue;
        }
        if (result.failedUntil != null && result.failedUntil > failedDollarUntil) {
          failedDollarUntil = result.failedUntil;
        }
      }

      cursor += 1;
      continue;
    }

    if (current !== '\\') {
      cursor += 1;
      continue;
    }

    const slashSize = slashRunLength(value, cursor);
    const delimiterIndex = cursor + slashSize - 1;
    const delimiterMarker = value[delimiterIndex + 1];

    // Pairs of slashes escape each other. With an odd run, only its final
    // slash participates in an escape or TeX delimiter.
    if (slashSize % 2 === 0) {
      cursor += slashSize;
      continue;
    }

    if (delimiterMarker === '$') {
      cursor = delimiterIndex + 2;
      continue;
    }

    if (delimiterMarker === '[' && !noMoreDisplayClose) {
      const match = findDisplayMathClose(value, delimiterIndex + 2, lineStart);
      if (match) {
        const blockStart = isMarkdownBlockStart(value, lineStart, delimiterIndex);
        if (!blockStart && lineStart !== match.closeLineStart) {
          const openingPrefix = markdownContinuationPrefix(value, lineStart, delimiterIndex);
          const closingPrefix = markdownContinuationPrefix(
            value,
            match.closeLineStart,
            match.closeIndex
          );
          let openingStart = delimiterIndex;
          while (
            openingStart > lineStart &&
            (value[openingStart - 1] === ' ' || value[openingStart - 1] === '\t')
          ) {
            openingStart -= 1;
          }

          if (openingStart > 0 && !hasLineBreakAt(value, openingStart - 1)) {
            replacements.push({
              start: openingStart,
              end: delimiterIndex + 2,
              value: `\n${openingPrefix}$$`,
            });
          } else {
            replacements.push({ start: delimiterIndex, end: delimiterIndex + 2, value: '$$' });
          }

          const afterDelimiter = match.closeIndex + 2;
          if (afterDelimiter < value.length && !hasLineBreakAt(value, afterDelimiter)) {
            replacements.push({
              start: afterDelimiter,
              end: afterDelimiter,
              value: `\n${closingPrefix}`,
            });
          }
        } else {
          replacements.push({ start: delimiterIndex, end: delimiterIndex + 2, value: '$$' });
        }

        replacements.push({ start: match.closeIndex, end: match.closeIndex + 2, value: '$$' });
        cursor = match.closeIndex + 2;
        lineStart = match.closeLineStart;
        continue;
      }

      if (value.indexOf('\\]', delimiterIndex + 2) === -1) {
        noMoreDisplayClose = true;
      }
      cursor = delimiterIndex + 2;
      continue;
    }

    if (delimiterMarker === '(' && inlineMathEnabled && delimiterIndex >= failedParenUntil) {
      const result = findParenInlineMathClose(
        value,
        delimiterIndex + 2,
        lineStart,
        blockquoteDepthAt(value, lineStart, delimiterIndex)
      );
      if (result.kind === 'match') {
        replacements.push({
          start: delimiterIndex,
          end: result.match.closeIndex + 2,
          value: formatInlineMathReplacement(result.match.body),
        });
        cursor = result.match.closeIndex + 2;
        lineStart = result.match.closeLineStart;
        continue;
      }
      if (result.failedUntil != null && result.failedUntil > failedParenUntil) {
        failedParenUntil = result.failedUntil;
      }
      cursor = delimiterIndex + 2;
      continue;
    }

    cursor += slashSize;
  }

  if (replacements.length === 0) return value;

  replacements.sort((left, right) => left.start - right.start || left.end - right.end);
  let normalized = '';
  let sourceIndex = 0;

  for (const replacement of replacements) {
    normalized += value.slice(sourceIndex, replacement.start);
    normalized += replacement.value;
    sourceIndex = replacement.end;
  }

  return normalized + value.slice(sourceIndex);
};
