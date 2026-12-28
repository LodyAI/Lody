/**
 * Extract `{@name code}` directives from a surface source. Directives are
 * brace-delimited blocks that may appear anywhere outside a JSX tag; the rest
 * of the source is the view, parsed as a JSX fragment.
 *
 * The scanner balances braces while skipping strings, template literals,
 * escapes and comments, so directive bodies may contain arbitrary JavaScript.
 */
import { GenuiError } from './errors.js';

export interface SurfaceDirective {
  readonly name: string;
  /** The code between `{@name` and the matching `}`. */
  readonly code: string;
  readonly offset: number;
}

export interface SplitSource {
  readonly view: string;
  readonly directives: SurfaceDirective[];
}

export interface TopLevelStatement {
  readonly code: string;
  readonly offset: number;
}

export interface SplitPrelude {
  readonly statements: TopLevelStatement[];
  readonly view: string;
  readonly pending: string;
}

const DIRECTIVE_HEAD = /\{@([a-zA-Z][a-zA-Z0-9_-]*)\s*/y;

export function splitDirectives(source: string): SplitSource {
  const { view, directives, pending } = split(source);
  if (pending !== null) {
    DIRECTIVE_HEAD.lastIndex = 0;
    const name = DIRECTIVE_HEAD.exec(pending)?.[1] ?? '';
    throw new GenuiError(
      'directives',
      `unclosed '{@${name}' directive`,
      source.length - pending.length
    );
  }
  return { view, directives };
}

/**
 * Streaming variant: an unclosed `{@name` directive is held back as `pending`
 * instead of failing, so a fence still being written parses what it has.
 */
export function splitDirectivesPartial(source: string): SplitSource & { pending: string } {
  const { view, directives, pending } = split(source);
  return { view, directives, pending: pending ?? '' };
}

function split(source: string): SplitSource & { pending: string | null } {
  const directives: SurfaceDirective[] = [];
  let view = '';
  let cursor = 0;

  while (cursor < source.length) {
    const brace = source.indexOf('{', cursor);
    if (brace === -1) {
      view += source.slice(cursor);
      break;
    }
    DIRECTIVE_HEAD.lastIndex = brace;
    const match = DIRECTIVE_HEAD.exec(source);
    if (!match) {
      view += source.slice(cursor, brace + 1);
      cursor = brace + 1;
      continue;
    }
    const name = match[1];
    const bodyStart = DIRECTIVE_HEAD.lastIndex;
    const end = scanBalanced(source, brace);
    if (end === -1) {
      view += source.slice(cursor, brace);
      return { view, directives, pending: source.slice(brace) };
    }
    view += source.slice(cursor, brace);
    directives.push({ name, code: source.slice(bodyStart, end - 1).trim(), offset: brace });
    cursor = end;
  }

  return { view, directives, pending: null };
}

/** Return the index just past the `}` that closes the `{` at `open`, or -1. */
export function scanBalanced(source: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < source.length) {
    const char = source[i];
    if (char === "'" || char === '"') {
      i = skipQuoted(source, i, char);
      if (i === -1) return -1;
      continue;
    }
    if (char === '`') {
      i = skipTemplate(source, i);
      if (i === -1) return -1;
      continue;
    }
    if (char === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (char === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 2;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

function skipQuoted(source: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === quote) return i + 1;
    i += 1;
  }
  return -1;
}

function skipTemplate(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === '`') return i + 1;
    if (source[i] === '$' && source[i + 1] === '{') {
      const end = scanBalanced(source, i + 1);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    i += 1;
  }
  return -1;
}

const DECL_START =
  /^(?:(?:const|let)\s+(?:[A-Za-z_$][\w$]*|[\[{])|function\s+[A-Za-z_$][\w$]*\s*\(|useInterval\s*\()/;
const CONTINUATION_LINE = /^(?:\.|[?][.:]|\?\?|&&|\|\||[?:,+\-*/%]=?(?!>))/;
const TRAILING_CONTINUATION = /(?:=>|\.|[?][.]|\?\?|&&|\|\||[?:,+\-*/%=])$/;

/**
 * Peel standard JavaScript declarations (`const`, `let`, `function`) from the
 * top of a `genui` block before JSX markup begins. In streaming mode, an
 * incomplete trailing declaration is returned in `pending` instead of failing.
 */
export function splitLeadingDeclarations(source: string, partial = false): SplitPrelude {
  const statements: TopLevelStatement[] = [];
  let cursor = 0;

  while (cursor < source.length) {
    const start = skipLeadingSpaceAndComments(source, cursor, partial);
    if (start === -1) {
      return { statements, view: '', pending: source.slice(cursor) };
    }
    if (start >= source.length) {
      return { statements, view: '', pending: '' };
    }
    const rest = source.slice(start);
    if (!DECL_START.test(rest)) {
      return { statements, view: source.slice(start), pending: '' };
    }

    const end = rest.startsWith('function')
      ? scanFunctionDeclaration(source, start)
      : rest.startsWith('useInterval')
        ? scanCallStatement(source, start)
        : scanVariableDeclaration(source, start, partial);

    if (end === -1) {
      if (partial) {
        return { statements, view: '', pending: source.slice(start) };
      }
      // Unterminated statement in a settled fence: pass remaining text so the
      // statement parser reports an actionable syntax diagnostic.
      statements.push({ code: source.slice(start).trim(), offset: start });
      return { statements, view: '', pending: '' };
    }

    statements.push({ code: source.slice(start, end).trim(), offset: start });
    cursor = end;
  }

  return { statements, view: '', pending: '' };
}

function skipLeadingSpaceAndComments(source: string, from: number, partial: boolean): number {
  let i = from;
  while (i < source.length) {
    if (/\s/.test(source[i])) {
      i += 1;
      continue;
    }
    if (source[i] === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (source[i] === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close === -1) return partial ? -1 : source.length;
      i = close + 2;
      continue;
    }
    break;
  }
  return i;
}

function scanCallStatement(source: string, start: number): number {
  const openParen = source.indexOf('(', start);
  if (openParen === -1) return -1;
  let end = scanBalancedDelim(source, openParen, '(', ')');
  if (end === -1) return -1;
  while (end < source.length && (source[end] === ' ' || source[end] === '\t')) end += 1;
  if (source[end] === ';') end += 1;
  return end;
}

function scanFunctionDeclaration(source: string, start: number): number {
  const openParen = source.indexOf('(', start);
  if (openParen === -1) return -1;
  const afterParams = scanBalancedDelim(source, openParen, '(', ')');
  if (afterParams === -1) return -1;
  const bodyStart = skipLeadingSpaceAndComments(source, afterParams, true);
  if (bodyStart === -1 || bodyStart >= source.length || source[bodyStart] !== '{') return -1;
  let end = scanBalanced(source, bodyStart);
  if (end === -1) return -1;
  while (end < source.length && (source[end] === ' ' || source[end] === '\t')) end += 1;
  if (source[end] === ';') end += 1;
  return end;
}

function scanVariableDeclaration(source: string, start: number, partial: boolean): number {
  let i = start;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let seenEquals = false;

  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      const next = skipQuoted(source, i, ch);
      if (next === -1) return -1;
      i = next;
      continue;
    }
    if (ch === '`') {
      const next = skipTemplate(source, i);
      if (next === -1) return -1;
      i = next;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close === -1) return -1;
      i = close + 2;
      continue;
    }

    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace += 1;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === '=' && paren === 0 && bracket === 0 && brace === 0) {
      if (
        source[i + 1] !== '=' &&
        source[i + 1] !== '>' &&
        source[i - 1] !== '!' &&
        source[i - 1] !== '<' &&
        source[i - 1] !== '>'
      ) {
        seenEquals = true;
      }
    }

    const atTop = paren === 0 && bracket === 0 && brace === 0;
    if (atTop && seenEquals) {
      if (ch === ';') return i + 1;
      if (ch === '\n' || ch === '\r') {
        const chunk = source.slice(start, i).trimEnd();
        const afterNl = skipLeadingSpaceAndComments(source, i + 1, partial);
        if (afterNl === -1) return -1;
        const nextLine = source.slice(afterNl);
        const continues =
          TRAILING_CONTINUATION.test(chunk) ||
          (nextLine.length > 0 && CONTINUATION_LINE.test(nextLine));
        if (!continues) return i;
      }
    }
    i += 1;
  }

  if (partial) return -1;
  return paren === 0 && bracket === 0 && brace === 0 && seenEquals ? source.length : -1;
}

function scanBalancedDelim(source: string, open: number, openCh: string, closeCh: string): number {
  let depth = 0;
  let i = open;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      i = skipQuoted(source, i, ch);
      if (i === -1) return -1;
      continue;
    }
    if (ch === '`') {
      i = skipTemplate(source, i);
      if (i === -1) return -1;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}
