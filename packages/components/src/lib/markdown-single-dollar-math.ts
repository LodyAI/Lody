type TexMathDelimiter = {
  kind: 'inline' | 'display';
  index: number;
  lineStart: number;
  blockStart: boolean;
};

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

const isWhitespace = (ch: string | undefined): boolean =>
  ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';

const isAsciiDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= '0' && ch <= '9';

const isEscapedAt = (value: string, index: number): boolean => {
  let slashCount = 0;
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\'; cursor -= 1) {
    slashCount += 1;
  }
  return slashCount % 2 === 1;
};

const stripQuotePrefix = (line: string): string => {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  while (i < line.length && line[i] === '>') {
    i += 1;
    if (line[i] === ' ' || line[i] === '\t') i += 1;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  }
  return line.slice(i);
};

const isInlineMathBreakLine = (value: string, lineStart: number, lineEnd: number): boolean => {
  const stripped = stripQuotePrefix(value.slice(lineStart, lineEnd).replace(/\r$/, ''));
  return (
    !stripped.trim() ||
    /^(`{3,}|~{3,})/.test(stripped) ||
    /^#{1,6}[ \t]/.test(stripped) ||
    /^(\*\s*\*\s*\*+|-\s*-\s*-+|_\s*_\s*_+)\s*$/.test(stripped) ||
    /^([-+*]|\d{1,9}[.)])[ \t]/.test(stripped) ||
    /^\$\$[ \t]*$/.test(stripped)
  );
};

const collapseInlineMath = (raw: string): string =>
  raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line, index) => (index === 0 ? line : stripQuotePrefix(line).trimStart()))
    .join(' ')
    .trim();

const wrapInlineDollarMath = (body: string): string => {
  let maxRun = 0;
  let run = 0;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === '$') {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  const fence = '$'.repeat(Math.max(2, maxRun + 1));
  const needPad = body[0] === '$' || body[body.length - 1] === '$' || body[body.length - 1] === '\\';
  return needPad ? `${fence} ${body} ${fence}` : `${fence}${body}${fence}`;
};

const looksLikeDisplayBody = (body: string): boolean => /\\begin\{|\\\\|\\boxed\{/.test(body);

const closingDisplayMathFenceEnd = (value: string, from: number): number => {
  let pos = from;
  while (pos < value.length) {
    const next = lineEndAfter(value, pos);
    const raw = value.slice(pos, next).replace(/\r?\n$/, '');
    if (/^ {0,3}(?:> ?)* {0,3}\$\$[ \t]*$/.test(raw)) return next;
    pos = next;
  }
  return -1;
};

/**
 * Normalizes TeX delimiters before Markdown/Streamdown parsing so `remark-math`
 * sees display blocks and (when enabled) inline `$...$` / `\\(...\\)` before
 * CommonMark/GFM emphasis, HTML, escape, or linkify passes split them.
 */
export const normalizeTexMathDelimiters = (value: string, inlineMathEnabled = false): string => {
  if (
    !value.includes('\\[') &&
    !value.includes('$$') &&
    (!inlineMathEnabled || (!value.includes('\\(') && !value.includes('$')))
  ) {
    return value;
  }
  const replacements: TextReplacement[] = [];
  let opening: TexMathDelimiter | null = null;
  let cursor = 0;
  let lineStart = 0;

  while (cursor < value.length) {
    if (cursor === lineStart) {
      const codeLineEnd = opening == null ? indentedCodeLineEnd(value, lineStart) : null;
      if (codeLineEnd != null) {
        cursor = codeLineEnd;
        lineStart = cursor;
        continue;
      }
      const fence = markdownFenceAt(value, lineStart);
      if (fence) {
        opening = null;
        cursor = fencedCodeEnd(value, lineStart, fence);
        lineStart = cursor;
        continue;
      }
    }

    const current = value[cursor];
    if (current === '\n') {
      if (
        opening?.kind === 'inline' &&
        isInlineMathBreakLine(value, cursor + 1, lineEndAfter(value, cursor + 1))
      ) {
        opening = null;
      }
      cursor += 1;
      lineStart = cursor;
      continue;
    }

    if (current === '`') {
      const size = backtickRunLength(value, cursor);
      const end = inlineCodeEnd(value, cursor, size);
      if (end != null) {
        opening = null;
        cursor = end;
        lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
        continue;
      }
      cursor += size;
      continue;
    }

    if (current === '[' && opening == null) {
      const end = markdownLinkEnd(value, cursor);
      if (end != null) {
        cursor = end;
        lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
        continue;
      }
    }

    if (current === '$') {
      let run = 1;
      while (cursor + run < value.length && value[cursor + run] === '$') run += 1;
      if (isEscapedAt(value, cursor)) {
        cursor += 1;
        continue;
      }
      if (run === 2 && opening == null) {
        const blockStart = isMarkdownBlockStart(value, lineStart, cursor);
        const afterOpen = cursor + 2;
        const openLineEnd = lineEndAfter(value, afterOpen);
        const restAfterOpen = value.slice(afterOpen, openLineEnd).replace(/\r?\n$/, '');
        if (blockStart && /^[ \t]*$/.test(restAfterOpen)) {
          const closeEnd = closingDisplayMathFenceEnd(value, openLineEnd);
          cursor = closeEnd !== -1 ? closeEnd : openLineEnd;
          lineStart = cursor;
          continue;
        }
        let close = -1;
        for (let p = afterOpen; p + 1 < value.length; p += 1) {
          if (value[p] === '\\') {
            p += 1;
            continue;
          }
          if (value[p] === '`') {
            const size = backtickRunLength(value, p);
            const end = inlineCodeEnd(value, p, size);
            if (end != null) {
              p = end - 1;
              continue;
            }
          }
          if (value[p] === '\n') {
            const nextStart = p + 1;
            if (!value.slice(nextStart, lineEndAfter(value, nextStart)).trim()) break;
          }
          if (value[p] === '$' && value[p + 1] === '$' && value[p + 2] !== '$') {
            close = p;
            break;
          }
        }
        if (close !== -1) {
          const body = value.slice(afterOpen, close);
          const afterClose = close + 2;
          const restAfterClose = value
            .slice(afterClose, lineEndAfter(value, afterClose))
            .replace(/\r?\n$/, '');
          const ownLine = blockStart && /^[ \t]*$/.test(restAfterClose);
          if (body.trim() && (ownLine || body.includes('\n') || looksLikeDisplayBody(body))) {
            const openingPrefix = markdownContinuationPrefix(value, lineStart, cursor);
            const closeLineStart = value.lastIndexOf('\n', close) + 1;
            const closingPrefix =
              markdownContinuationPrefix(value, closeLineStart, close) || openingPrefix;
            let openingStart = cursor;
            if (!blockStart) {
              while (
                openingStart > lineStart &&
                (value[openingStart - 1] === ' ' || value[openingStart - 1] === '\t')
              ) {
                openingStart -= 1;
              }
            }
            let replaceEnd = afterClose;
            const needTrail = afterClose < value.length && !hasLineBreakAt(value, afterClose);
            if (needTrail) {
              while (
                replaceEnd < value.length &&
                (value[replaceEnd] === ' ' || value[replaceEnd] === '\t')
              ) {
                replaceEnd += 1;
              }
            }
            const lead =
              !blockStart && openingStart > 0 && !hasLineBreakAt(value, openingStart - 1)
                ? `\n${openingPrefix}`
                : '';
            const trail =
              needTrail && replaceEnd < value.length && !hasLineBreakAt(value, replaceEnd)
                ? `\n${closingPrefix}`
                : '';
            const prefixTrimmed = openingPrefix.trimEnd();
            const blockBody = body
              .replace(/^\r?\n+|\r?\n+$/g, '')
              .trim()
              .split(/\r?\n/)
              .map((line, index) => {
                if (index === 0 || !openingPrefix) return `${openingPrefix}${line}`;
                if (prefixTrimmed && line.trimStart().startsWith(prefixTrimmed)) return line;
                return `${openingPrefix}${line}`;
              })
              .join('\n');
            replacements.push({
              start: openingStart,
              end: replaceEnd,
              value: `${lead}$$\n${blockBody}\n${closingPrefix}$$${trail}`,
            });
            cursor = replaceEnd;
            lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
            continue;
          }
          cursor = afterClose;
          lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
          continue;
        }
        cursor += run;
        continue;
      }
      if (run === 1 && inlineMathEnabled && opening == null && !isWhitespace(value[cursor + 1])) {
        let close = -1;
        for (let p = cursor + 1; p < value.length; p += 1) {
          const ch = value[p];
          if (ch === '\\') {
            p += 1;
            continue;
          }
          if (ch === '`') {
            const size = backtickRunLength(value, p);
            const end = inlineCodeEnd(value, p, size);
            if (end != null) {
              p = end - 1;
              continue;
            }
          }
          if (ch === '\n') {
            const nextStart = p + 1;
            if (isInlineMathBreakLine(value, nextStart, lineEndAfter(value, nextStart))) break;
            continue;
          }
          if (ch === '$') {
            // Do not cross a `$$` display/double-dollar boundary inside single-dollar math.
            if (value[p + 1] === '$') break;
            if (!isWhitespace(value[p - 1]) && !isAsciiDigit(value[p + 1])) {
              close = p;
              break;
            }
            // Stop at a whitespace-preceded `$` followed by non-whitespace so an
            // unclosed currency amount like `$5` never swallows a later `$x$`.
            if (isWhitespace(value[p - 1]) && !isWhitespace(value[p + 1])) break;
          }
        }
        if (close !== -1) {
          const body = collapseInlineMath(value.slice(cursor + 1, close));
          if (body) {
            replacements.push({ start: cursor, end: close + 1, value: wrapInlineDollarMath(body) });
            cursor = close + 1;
            lineStart = value.lastIndexOf('\n', cursor - 1) + 1;
            continue;
          }
        }
      }
      cursor += run;
      continue;
    }

    if (current !== '\\') {
      cursor += 1;
      continue;
    }

    const slashSize = slashRunLength(value, cursor);
    const delimiterIndex = cursor + slashSize - 1;
    const delimiterMarker = value[delimiterIndex + 1];
    const inlineDelimiter = delimiterMarker === '(' || delimiterMarker === ')';

    // Pairs of slashes escape each other. With an odd run, only its final
    // slash participates in the TeX delimiter and any preceding pairs remain.
    if (
      slashSize % 2 === 0 ||
      (delimiterMarker !== '(' &&
        delimiterMarker !== ')' &&
        delimiterMarker !== '[' &&
        delimiterMarker !== ']') ||
      (inlineDelimiter && !inlineMathEnabled)
    ) {
      cursor += slashSize;
      continue;
    }

    const kind = inlineDelimiter ? 'inline' : 'display';
    if (delimiterMarker === '(' || delimiterMarker === '[') {
      opening = {
        kind,
        index: delimiterIndex,
        lineStart,
        blockStart:
          delimiterMarker === '[' && isMarkdownBlockStart(value, lineStart, delimiterIndex),
      };
    } else if ((delimiterMarker === ')' || delimiterMarker === ']') && opening?.kind === kind) {
      if (kind === 'inline' && opening.lineStart !== lineStart) {
        const body = collapseInlineMath(value.slice(opening.index + 2, delimiterIndex));
        replacements.push({ start: opening.index, end: delimiterIndex + 2, value: wrapInlineDollarMath(body) });
      } else if (kind === 'display' && !opening.blockStart && opening.lineStart !== lineStart) {
        const openingPrefix = markdownContinuationPrefix(value, opening.lineStart, opening.index);
        const closingPrefix = markdownContinuationPrefix(value, lineStart, delimiterIndex);
        let openingStart = opening.index;
        while (
          openingStart > opening.lineStart &&
          (value[openingStart - 1] === ' ' || value[openingStart - 1] === '\t')
        ) {
          openingStart -= 1;
        }
        if (openingStart > 0 && !hasLineBreakAt(value, openingStart - 1)) {
          replacements.push({
            start: openingStart,
            end: opening.index + 2,
            value: `\n${openingPrefix}$$`,
          });
        } else {
          replacements.push({ start: opening.index, end: opening.index + 2, value: '$$' });
        }
        const afterDelimiter = delimiterIndex + 2;
        if (afterDelimiter < value.length && !hasLineBreakAt(value, afterDelimiter)) {
          replacements.push({
            start: afterDelimiter,
            end: afterDelimiter,
            value: `\n${closingPrefix}`,
          });
        }
        replacements.push({ start: delimiterIndex, end: delimiterIndex + 2, value: '$$' });
      } else {
        replacements.push({ start: opening.index, end: opening.index + 2, value: '$$' });
        replacements.push({ start: delimiterIndex, end: delimiterIndex + 2, value: '$$' });
      }
      opening = null;
    }

    cursor = delimiterIndex + 2;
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
