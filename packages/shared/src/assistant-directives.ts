/**
 * Strips host-internal assistant directives that models may emit as prose or commentary
 * when using ChatGPT/Codex desktop tools (such as `@oai/cua-repl` / `unified-computer-use`'s
 * `::browser-complete{title="..."}` lifecycle marker).
 *
 * The grammar mirrors OpenAI Codex's `codex-rs/tui/src/assistant_directives.rs`
 * (`1..=3` colons, directive name, braced `key=value` attributes, literal-then-backslash
 * quote handling) so valid directives outside code spans, fenced code blocks, and backslash
 * escapes are removed identically across streaming, storage, export, and rendering.
 */

const STRIPPED_DIRECTIVE_PREFIXES = ['browser-complete{'] as const;
const FAST_PATH_TOKEN = 'browser-complete';

/** Upper bound on one directive's length; bounds both scan time and streaming holdback. */
export const MAX_ASSISTANT_DIRECTIVE_LENGTH = 4096;
/** Tail context needed to catch a directive split across incremental stream appends. */
export const ASSISTANT_DIRECTIVE_SCAN_TAIL = MAX_ASSISTANT_DIRECTIVE_LENGTH;
const MAX_FENCE_INFO_LINE = 256;

type ParseDirectiveResult = { readonly end: number } | 'partial' | null;
type AfterStrippedState = 'none' | 'line_start' | 'blank_lines' | 'inline';

/**
 * Streaming filter that strips host-internal assistant directives from streamed text,
 * holding back only an incomplete directive, fence/code delimiter run, or post-directive
 * carriage return that a later delta may complete.
 */
export class AssistantDirectiveStream {
  private pending = '';
  private atLineStart = true;
  private lineIndent = 0;
  private hasEmitted = false;
  private emittedTrailingNewlines = 0;
  private emittedTrailingInlineSpace = false;
  private emittedPrevWasColon = false;
  private emittedTrailingBackslashes = 0;
  private fenceChar: '' | '`' | '~' = '';
  private fenceLen = 0;
  private inlineCodeRun = 0;
  private afterStripped: AfterStrippedState = 'none';

  /** Returns the portion of `delta` safe to emit now with complete directives removed. */
  push(delta: string): string {
    if (!delta && !this.pending) return '';
    const text = this.pending + delta;
    this.pending = '';
    let output = '';
    let index = 0;

    while (index < text.length) {
      const ch = text[index]!;

      // Absorb line-break / duplicate-space residue left directly after a stripped directive.
      if (this.afterStripped !== 'none') {
        if (this.afterStripped !== 'blank_lines' && (ch === ' ' || ch === '\t')) {
          index += 1;
          continue;
        }
        if (this.afterStripped !== 'inline' && (ch === '\r' || ch === '\n')) {
          if (ch === '\r' && index + 1 === text.length) break;
          index += ch === '\r' && text[index + 1] === '\n' ? 2 : 1;
          if (this.afterStripped === 'line_start') {
            this.afterStripped =
              !this.hasEmitted || this.emittedTrailingNewlines >= 2 ? 'blank_lines' : 'none';
          }
          continue;
        }
        this.afterStripped = 'none';
      }

      // Inside a fenced code block: preserve verbatim until a matching closing fence.
      if (this.fenceLen > 0) {
        if (ch === this.fenceChar && this.lineIndent >= 0 && this.lineIndent <= 3) {
          let end = index;
          while (end < text.length && text[end] === this.fenceChar) end += 1;
          if (end === text.length) break;
          if (end - index >= this.fenceLen) {
            let after = end;
            while (after < text.length && (text[after] === ' ' || text[after] === '\t')) after += 1;
            if (after === text.length && after - index < MAX_ASSISTANT_DIRECTIVE_LENGTH) break;
            if (after < text.length && (text[after] === '\n' || text[after] === '\r')) {
              this.fenceChar = '';
              this.fenceLen = 0;
            }
          }
          output += this.emitSlice(text, index, end);
          index = end;
          continue;
        }
        output += this.emitChar(ch);
        index += 1;
        continue;
      }

      // Potential tilde fenced code block at line start (outside inline code).
      if (ch === '~' && this.inlineCodeRun === 0 && this.lineIndent >= 0 && this.lineIndent <= 3) {
        let end = index;
        while (end < text.length && text[end] === '~') end += 1;
        if (end === text.length) break;
        if (end - index >= 3) {
          this.fenceChar = '~';
          this.fenceLen = end - index;
        }
        output += this.emitSlice(text, index, end);
        index = end;
        continue;
      }

      // Backtick run: opens/closes inline code spans or opens a backtick fenced code block.
      if (ch === '`') {
        let end = index;
        while (end < text.length && text[end] === '`') end += 1;
        if (end === text.length) break;
        const run = end - index;
        if (this.inlineCodeRun === 0 && run >= 3 && this.lineIndent >= 0 && this.lineIndent <= 3) {
          const infoLimit = Math.min(text.length, end + MAX_FENCE_INFO_LINE);
          let scan = end;
          let foundBacktick = false;
          let foundLineEnd = false;
          while (scan < infoLimit) {
            if (text[scan] === '`') {
              foundBacktick = true;
              break;
            }
            if (text[scan] === '\n' || text[scan] === '\r') {
              foundLineEnd = true;
              break;
            }
            scan += 1;
          }
          if (!foundBacktick && !foundLineEnd && infoLimit === text.length) break;
          if (foundBacktick) this.inlineCodeRun = run;
          else {
            this.fenceChar = '`';
            this.fenceLen = run;
          }
        } else if (this.inlineCodeRun === 0) {
          this.inlineCodeRun = run;
        } else if (this.inlineCodeRun === run) {
          this.inlineCodeRun = 0;
        }
        output += this.emitSlice(text, index, end);
        index = end;
        continue;
      }

      // Directive candidate: first `:` of a run, outside code, and not backslash-escaped.
      if (
        ch === ':' &&
        this.inlineCodeRun === 0 &&
        !this.emittedPrevWasColon &&
        this.emittedTrailingBackslashes % 2 === 0
      ) {
        const parsed = parseStrippedDirective(text, index);
        if (parsed === 'partial') break;
        if (parsed !== null) {
          this.afterStripped = this.atLineStart
            ? 'line_start'
            : this.emittedTrailingInlineSpace
              ? 'inline'
              : 'none';
          index = parsed.end;
          continue;
        }
      }

      output += this.emitChar(ch);
      index += 1;
    }

    this.pending = text.slice(index);
    return output;
  }

  /** Releases any held-back incomplete text once the message or segment ends. */
  flush(): string {
    const rest = this.pending;
    this.pending = '';
    if (
      rest === '\r' &&
      (this.afterStripped === 'line_start' || this.afterStripped === 'blank_lines')
    ) {
      this.afterStripped = 'none';
      return '';
    }
    if (rest.length > 0) {
      this.afterStripped = 'none';
      return this.emitSlice(rest, 0, rest.length);
    }
    return '';
  }

  /** Resets all streaming state for a new turn or message. */
  reset(): void {
    this.pending = '';
    this.atLineStart = true;
    this.lineIndent = 0;
    this.hasEmitted = false;
    this.emittedTrailingNewlines = 0;
    this.emittedTrailingInlineSpace = false;
    this.emittedPrevWasColon = false;
    this.emittedTrailingBackslashes = 0;
    this.fenceChar = '';
    this.fenceLen = 0;
    this.inlineCodeRun = 0;
    this.afterStripped = 'none';
  }

  private emitSlice(text: string, start: number, end: number): string {
    for (let i = start; i < end; i += 1) this.recordEmittedChar(text[i]!);
    return text.slice(start, end);
  }

  private emitChar(ch: string): string {
    this.recordEmittedChar(ch);
    return ch;
  }

  private recordEmittedChar(ch: string): void {
    this.hasEmitted = true;
    if (ch === '\n') {
      this.atLineStart = true;
      this.lineIndent = 0;
      this.emittedTrailingNewlines = Math.min(2, this.emittedTrailingNewlines + 1);
      this.emittedTrailingInlineSpace = false;
      this.emittedPrevWasColon = false;
      this.emittedTrailingBackslashes = 0;
      if (this.fenceLen === 0 && this.emittedTrailingNewlines >= 2) this.inlineCodeRun = 0;
      return;
    }
    if (ch === '\r') {
      this.emittedTrailingInlineSpace = false;
      this.emittedPrevWasColon = false;
      this.emittedTrailingBackslashes = 0;
      return;
    }
    this.atLineStart = false;
    this.emittedTrailingNewlines = 0;
    if (ch === ' ' && this.lineIndent >= 0) {
      this.lineIndent += 1;
      this.emittedTrailingInlineSpace = false;
    } else {
      this.lineIndent = -1;
      this.emittedTrailingInlineSpace = ch === ' ' || ch === '\t';
    }
    this.emittedPrevWasColon = ch === ':';
    this.emittedTrailingBackslashes = ch === '\\' ? this.emittedTrailingBackslashes + 1 : 0;
  }
}

/**
 * Strips host-internal assistant directives (such as `::browser-complete{title="..."}`)
 * from complete assistant text, matching `AssistantDirectiveStream` identically.
 */
export function stripAssistantDirectives(text: string): string {
  if (!text.includes(FAST_PATH_TOKEN)) return text;
  const stream = new AssistantDirectiveStream();
  return stream.push(text) + stream.flush();
}

function parseStrippedDirective(text: string, start: number): ParseDirectiveResult {
  return (
    parseStrippedDirectiveWith(text, start, false) ?? parseStrippedDirectiveWith(text, start, true)
  );
}

function parseStrippedDirectiveWith(
  text: string,
  start: number,
  backslashEscapesQuote: boolean
): ParseDirectiveResult {
  const limit = Math.min(text.length, start + MAX_ASSISTANT_DIRECTIVE_LENGTH);
  const ended = (): ParseDirectiveResult => (limit === text.length ? 'partial' : null);

  let index = start;
  while (index < limit && text[index] === ':') index += 1;
  if (index - start === 0 || index - start > 3) return null;
  if (index === limit) return ended();

  let matched = false;
  let partialPrefix = false;
  for (const prefix of STRIPPED_DIRECTIVE_PREFIXES) {
    let cursor = index;
    let prefixIndex = 0;
    while (prefixIndex < prefix.length && cursor < limit && text[cursor] === prefix[prefixIndex]) {
      cursor += 1;
      prefixIndex += 1;
    }
    if (prefixIndex === prefix.length) {
      matched = true;
      index = cursor;
      break;
    }
    if (cursor === limit) partialPrefix = true;
  }
  if (!matched) return partialPrefix ? ended() : null;

  const keys = new Set<string>();
  while (true) {
    index = skipHorizontalSpaces(text, index, limit);
    if (index === limit) return ended();
    if (text[index] === '}') return { end: index + 1 };

    const keyStart = index;
    while (index < limit && isDirectiveNameChar(text[index]!)) index += 1;
    if (index === limit) return ended();
    const key = text.slice(keyStart, index);
    if (key.length === 0 || keys.has(key)) return null;
    keys.add(key);

    index = skipHorizontalSpaces(text, index, limit);
    if (index === limit) return ended();
    if (text[index] !== '=') return null;
    index = skipHorizontalSpaces(text, index + 1, limit);
    if (index === limit) return ended();

    const quote = text[index]!;
    if (quote === '"' || quote === "'") {
      index += 1;
      while (true) {
        if (index === limit) return ended();
        const ch = text[index]!;
        if (ch === quote) break;
        if (ch === '\n' || ch === '\r') return null;
        if (backslashEscapesQuote && ch === '\\') {
          if (index + 1 === limit) return ended();
          if (text[index + 1] === quote) {
            index += 2;
            continue;
          }
        }
        index += 1;
      }
      index += 1;
    } else {
      const valueStart = index;
      while (index < limit && !isUnquotedValueStop(text[index]!)) index += 1;
      if (index === limit) return ended();
      if (index === valueStart) return null;
    }
  }
}

function skipHorizontalSpaces(text: string, index: number, limit: number): number {
  while (index < limit && (text[index] === ' ' || text[index] === '\t')) index += 1;
  return index;
}

function isDirectiveNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 45
  );
}

function isUnquotedValueStop(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '}' || ch === '\n' || ch === '\r';
}
