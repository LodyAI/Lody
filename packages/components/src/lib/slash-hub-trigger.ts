export type SlashTriggerChar = '/' | '、';

export type SlashHubScope =
  | 'whats-new'
  | 'role'
  | 'agent'
  | 'model'
  | 'reasoning'
  | 'usage'
  | 'machine'
  | 'project'
  | 'branch'
  | 'permission'
  | 'mcp'
  | 'prompts'
  | 'commands'
  | `config:${string}`;

export type SlashTriggerMatch = {
  trigger: SlashTriggerChar;
  /** Index of `/` or `、` in the full composer string. */
  triggerIndex: number;
  /** Exclusive end index of the active trigger span (the caret). */
  replaceEnd: number;
  /** Full text after the trigger up to the caret. */
  rawQuery: string;
  /** Inline scope parsed from `/machine foo` or explicit `activeScope`. */
  inlineScope: SlashHubScope | null;
  /** Search query within the active level (root or sub-level). */
  query: string;
  /** True when any non-whitespace body text exists outside the active trigger span. */
  hasBodyText: boolean;
  /** True when non-whitespace text precedes the trigger (mid-sentence trigger). */
  isMidSentence: boolean;
};

const INLINE_SCOPE_ALIAS_MAP: Readonly<Record<string, SlashHubScope>> = {
  new: 'whats-new',
  whatsnew: 'whats-new',
  'whats-new': 'whats-new',
  role: 'role',
  roles: 'role',
  agent: 'agent',
  harness: 'agent',
  model: 'model',
  reasoning: 'reasoning',
  effort: 'reasoning',
  usage: 'usage',
  quota: 'usage',
  machine: 'machine',
  project: 'project',
  branch: 'branch',
  permission: 'permission',
  mode: 'permission',
  mcp: 'mcp',
  prompt: 'prompts',
  prompts: 'prompts',
  command: 'commands',
  commands: 'commands',
};

export function getScopeSlashToken(scope: SlashHubScope): string {
  if (scope.startsWith('config:')) {
    return scope.slice('config:'.length);
  }
  return scope;
}

export function isSlashTriggerChar(char: string | undefined): char is SlashTriggerChar {
  return char === '/' || char === '、';
}

/**
 * Detects an active `/` or `、` trigger at `caret`.
 *
 * Rules:
 * - Trigger must be at index 0 or immediately preceded by whitespace (`\s`),
 *   so URLs (`https://`) and paths (`src/app.tsx`) never trigger.
 * - At root level (`activeScope === null`):
 *   - Whitespace ends the trigger unless the token before the first space is a
 *     known scope keyword (e.g. `/machine mac` or `/model opus`) and the caret
 *     stays on the same line.
 *   - Queries containing `/` or `.` (e.g. `/usr/bin`, `/foo.ts`) immediately
 *     suppress the menu so file paths never hijack typing.
 * - Inside an explicit `activeScope` (entered via Enter/Tab/click):
 *   - Spaces are allowed within the same line to filter multi-word labels
 *     (e.g. `Mac Studio`). Newlines close the trigger.
 */
export function detectSlashHubTrigger(
  text: string,
  caret: number,
  activeScope: SlashHubScope | null = null
): SlashTriggerMatch | null {
  if (!text) return null;
  const clampedCaret = Math.max(0, Math.min(caret, text.length));
  if (clampedCaret === 0) return null;

  // Never trigger if the caret is immediately inside a word on the right
  // (e.g. cursor moved back to `/foo|bar` -> allow, wait: only block if char right
  // after caret is non-whitespace and not a newline? Allow editing inside query,
  // but check textAfterCaret only for body-text detection.)
  const lineStart = text.lastIndexOf('\n', clampedCaret - 1) + 1;

  // Walk backwards on the current line to find a valid trigger candidate.
  for (let index = clampedCaret - 1; index >= lineStart; index -= 1) {
    const ch = text[index];
    if (!isSlashTriggerChar(ch)) continue;

    // Boundary check: start of text or preceded by whitespace.
    if (index > 0 && !/\s/.test(text[index - 1] ?? '')) {
      continue;
    }

    const rawQuery = text.slice(index + 1, clampedCaret);

    // Compute body text outside [index, clampedCaret].
    const before = text.slice(0, index);
    const after = text.slice(clampedCaret);
    const hasBodyText = before.trim().length > 0 || after.trim().length > 0;
    const isMidSentence = before.trim().length > 0;

    // Check if rawQuery starts with `<scopeToken> ` (or `<scopeToken>:`)
    const scopeSepIndex = rawQuery.search(/[\s:]/);
    if (activeScope !== null) {
      if (rawQuery.includes('\n')) return null;
      const expectedToken = getScopeSlashToken(activeScope).toLowerCase();
      if (scopeSepIndex !== -1) {
        const prefixToken = rawQuery.slice(0, scopeSepIndex).toLowerCase();
        if (prefixToken === expectedToken || INLINE_SCOPE_ALIAS_MAP[prefixToken] === activeScope) {
          const subQuery = rawQuery.slice(scopeSepIndex + 1);
          return {
            trigger: ch,
            triggerIndex: index,
            replaceEnd: clampedCaret,
            rawQuery,
            inlineScope: activeScope,
            query: subQuery,
            hasBodyText,
            isMidSentence,
          };
        }
      }
      // If user backspaced into the scope prefix token itself (e.g. `/mach`),
      // fall through to root detection so editing stays natural.
      if (rawQuery.toLowerCase() === expectedToken) {
        return {
          trigger: ch,
          triggerIndex: index,
          replaceEnd: clampedCaret,
          rawQuery,
          inlineScope: activeScope,
          query: '',
          hasBodyText,
          isMidSentence,
        };
      }
    }

    // Root-level detection.
    if (scopeSepIndex !== -1) {
      const separator = rawQuery[scopeSepIndex];
      const prefixToken = rawQuery.slice(0, scopeSepIndex).toLowerCase();
      const mappedScope = INLINE_SCOPE_ALIAS_MAP[prefixToken] ?? null;
      // Only treat `/scope <term>` as an inline scope drill-down when not mid-sentence
      // OR when using explicit `:` separator, so mid-sentence prose like
      // "use /model and then run" does not stay stuck open on spaces.
      if (mappedScope && (separator === ':' || !isMidSentence)) {
        const subQuery = rawQuery.slice(scopeSepIndex + 1);
        if (subQuery.includes('\n')) return null;
        return {
          trigger: ch,
          triggerIndex: index,
          replaceEnd: clampedCaret,
          rawQuery,
          inlineScope: mappedScope,
          query: subQuery,
          hasBodyText,
          isMidSentence,
        };
      }
      // Space after a non-scope token ends the trigger search.
      return null;
    }

    // Path-like characters (`/` or `.`) inside root query auto-dismiss.
    if (rawQuery.includes('/') || rawQuery.includes('.')) {
      return null;
    }

    return {
      trigger: ch,
      triggerIndex: index,
      replaceEnd: clampedCaret,
      rawQuery,
      inlineScope: null,
      query: rawQuery,
      hasBodyText,
      isMidSentence,
    };
  }

  return null;
}

/**
 * Mid-sentence Enter anti-hijacking rule:
 * - At start of composer (`!isMidSentence`): always default-highlight item 0.
 * - Mid-sentence with a typed query: default-highlight ONLY when the top match
 *   is exact (0), prefix (1), or word-prefix (2). Pure substring/subsequence
 *   fuzzy matches (tier >= 3) leave highlight unset (`-1`) so Enter sends or
 *   inserts a newline naturally until the user presses ArrowDown.
 */
export function shouldDefaultHighlightSlashMatch({
  isMidSentence,
  query,
  topMatchTier,
  inSubScope = false,
}: {
  isMidSentence: boolean;
  query: string;
  topMatchTier: number | null;
  inSubScope?: boolean;
}): boolean {
  if (inSubScope) return true;
  if (!isMidSentence) return true;
  if (query.trim().length === 0) return true;
  if (topMatchTier === null) return false;
  return topMatchTier <= 2;
}

/**
 * Auto-dismiss once the user has typed more than 2 consecutive characters with
 * zero matching items.
 */
export function shouldAutoDismissZeroMatches(consecutiveZeroMatchChars: number): boolean {
  return consecutiveZeroMatchChars > 2;
}

/**
 * Removes the active `/...` trigger span from `text`, keeping surrounding prose
 * tidy without leaving stray double spaces.
 */
export function stripSlashTriggerSpan(
  text: string,
  triggerIndex: number,
  replaceEnd: number
): { nextValue: string; nextCaret: number } {
  const before = text.slice(0, triggerIndex);
  const after = text.slice(replaceEnd);

  // If the trigger was preceded by a single space and nothing follows (or another space follows),
  // collapse the trailing separator space so the caret lands cleanly after the previous word.
  if (before.endsWith(' ') && (after.length === 0 || after.startsWith(' '))) {
    const trimmedBefore = before.slice(0, -1);
    return {
      nextValue: trimmedBefore + after,
      nextCaret: trimmedBefore.length,
    };
  }

  return {
    nextValue: before + after,
    nextCaret: before.length,
  };
}

/**
 * Replaces the active `/...` trigger span with `replacement` (for example,
 * `/machine ` when drilling into a scope or `/compact ` when inserting a command).
 */
export function replaceSlashTriggerSpan(
  text: string,
  triggerIndex: number,
  replaceEnd: number,
  replacement: string
): { nextValue: string; nextCaret: number } {
  const before = text.slice(0, triggerIndex);
  const after = text.slice(replaceEnd);
  return {
    nextValue: before + replacement + after,
    nextCaret: before.length + replacement.length,
  };
}
