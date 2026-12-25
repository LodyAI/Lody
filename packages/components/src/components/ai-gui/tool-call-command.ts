import { normalizeWorktreePathsInText } from '@/lib/worktree-path';

type TerminalCommandLike = { command?: unknown; args?: readonly unknown[] | null };

/** `bash`, `/bin/zsh`, `/usr/bin/sh`… — a shell that only wraps the real script. */
const SHELL_WRAPPER = /^(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:bash|sh|zsh|dash|fish)$/u;
/** `-c`, `-lc`, `-cl`: the flag after which the shell's one argument is the script. */
const SHELL_SCRIPT_FLAG = /^-(?:l?c|cl)$/u;
const SHELL_SAFE_WORD = /^[\w@%+=:,./~-]+$/u;
const COMMAND_ACTION_PREFIX = /^(run|execute|bash|shell|command)(:|\s)\s*([\s\S]+)$/iu;
/**
 * Prose prefixes that wrap an inline Markdown code span (e.g. `Check \`...\``,
 * `运行 \`...\``) rather than POSIX shell command substitution (`echo \`date\``).
 */
const MARKDOWN_PROSE_PREFIX = /^(?:[A-Z][a-z]+(?::|\s)|[^\x00-\x7F])/u;

const quoteShellWord = (word: string) =>
  word === '' ? "''" : SHELL_SAFE_WORD.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;

const unwrapOuterBackticks = (value: string): string | null => {
  const trimmed = value.trim();
  const fenced = extractFencedToolText(trimmed);
  if (fenced !== null) return fenced.trim();
  const doubleTick = /^``([\s\S]*?)``$/u.exec(trimmed);
  if (doubleTick && !doubleTick[1]!.includes('``')) return doubleTick[1]!.trim();
  const singleTick = /^`([^`]+)`$/u.exec(trimmed);
  if (singleTick) return singleTick[1]!.trim();
  // Unclosed leading backtick left behind by history truncation (e.g. `` `git status…``).
  if (trimmed.startsWith('`') && !trimmed.slice(1).includes('`')) {
    return trimmed.slice(1).trim();
  }
  return null;
};

/**
 * Unwraps Markdown inline-code backticks (`…` or ``…``) embedded inside prose
 * or title text, plus any unmatched backtick left behind by truncation.
 */
export function stripInlineMarkdownBackticks(value: string): string {
  if (!value.includes('`')) return value;
  return value.replace(/``([\s\S]*?)``/gu, (_, inner: string) => inner.trim()).replace(/`/gu, '');
}

/**
 * Strips raw Markdown code wrapping from a command string rendered inside a
 * code box: fenced blocks, outer single/double backticks, leading verb+backtick
 * wrappers (such as ``Run `pnpm --filter @relay/web test ...` ``, including
 * truncated titles missing their closing backtick), and embedded Markdown
 * inline-code spans in prose titles, while preserving genuine POSIX shell
 * command substitution (such as ``echo `date` ``, ``bash -c 'echo `id`'``,
 * ``command -v `basename $SHELL` ``) and quoted literal backticks (such as
 * ``rg '```' README.md``).
 */
export function stripCommandBackticks(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.includes('`')) return value;

  const unwrappedWhole = unwrapOuterBackticks(trimmed);
  if (unwrappedWhole !== null) return unwrappedWhole;

  const prefixMatch = COMMAND_ACTION_PREFIX.exec(trimmed);
  if (prefixMatch) {
    const [, verb, separator, rawRest] = prefixMatch;
    const rest = rawRest!.trim();
    const unwrappedRest = unwrapOuterBackticks(rest);
    if (unwrappedRest !== null) return unwrappedRest;
    // Lowercase space-separated invocations (`bash -c 'echo `id`'`,
    // `command -v `basename $SHELL``) are genuine shell commands, not prose titles.
    const isTitleWrapper = rest.startsWith('`') || separator === ':' || /^[A-Z]/u.test(verb!);
    if (isTitleWrapper) {
      return stripInlineMarkdownBackticks(trimmed);
    }
    return value;
  }

  // Multiple backtick-wrapped spans starting with code (`a` && `b`, ``a`` && ``b``)
  // or capitalized/non-ASCII prose titles (`Check `git status``, `运行 `pnpm test``).
  if (
    /^`[^`]+`/u.test(trimmed) ||
    /^``[\s\S]+?``/u.test(trimmed) ||
    MARKDOWN_PROSE_PREFIX.test(trimmed)
  ) {
    return stripInlineMarkdownBackticks(trimmed);
  }

  return value;
}

/**
 * The command a reader would have typed. Codex stores `["/bin/bash", "-lc",
 * "<script>"]`; showing the wrapper put one fixed prefix in front of every
 * command and made the script one quoted word, so the highlighter coloured it
 * as a string. Any other argv is joined with the quoting a shell needs, so a
 * pattern with a space reads as one argument, not two. Session worktree roots
 * shorten to `.` the way the step's title already does.
 */
export function formatToolCommand(block: TerminalCommandLike): string {
  const command = normalizeWorktreePathsInText(String(block.command ?? ''));
  const args = (block.args ?? []).map((arg) => normalizeWorktreePathsInText(String(arg)));
  if (SHELL_WRAPPER.test(command)) {
    const [first, second, third] = args;
    if (args.length === 2 && first && SHELL_SCRIPT_FLAG.test(first)) {
      return stripCommandBackticks(second ?? '');
    }
    if (args.length === 3 && first === '-l' && second === '-c') {
      return stripCommandBackticks(third ?? '');
    }
  }
  if (args.length === 0) return stripCommandBackticks(command);
  return [command, ...args.map(quoteShellWord)].filter(Boolean).join(' ');
}

const collapseWhitespace = (value: string) => value.replace(/\s+/gu, ' ').trim();

const visibleCommandText = (value: string) =>
  // A provider can link a file path inside a textual command echo. The reader
  // sees the link label, so compare that visible text with the structured command.
  (unwrapOuterBackticks(value) ?? value).replace(/\[([^\]\n]+)\]\((?:<[^>\n]+>|[^)\n]+)\)/gu, '$1');

/**
 * Whether a tool's text block only restates its command. Some agents send the
 * command as a text block beside the structured one, and that block used to
 * render as Markdown above the command itself — the same script twice, the
 * first copy with `*` read as emphasis and paths turned into file chips.
 */
export function isToolCommandEcho(text: string, commands: readonly string[]): boolean {
  const echoed = collapseWhitespace(normalizeWorktreePathsInText(visibleCommandText(text)));
  if (!echoed) return false;
  return commands.some((command) => collapseWhitespace(command) === echoed);
}

/** ToolSearch returns a machine-readable reference, not prose from the agent. */
export function isToolSearchTitle(title: string | null | undefined): boolean {
  return title?.replace(/[\s_-]+/gu, '').toLowerCase() === 'toolsearch';
}

/**
 * The body of a text result that is exactly one fenced block (a terminal
 * snapshot, a file excerpt). It is machine text, so it renders verbatim rather
 * than as a Markdown code block inside the tool's own sheet.
 */
export function extractFencedToolText(text: string): string | null {
  const fenced = /^```[^\n`]*\n([\s\S]*?)\n?```\s*$/u.exec(text.trim());
  return fenced ? (fenced[1] ?? '') : null;
}
