/**
 * Replay Prompt Builder
 *
 * Constructs bounded replay prompts when native ACP resume is unavailable (`resume`)
 * or when handing a conversation over to a different agent (`agent_switch`).
 *
 * Cross-provider handovers pass every exported text, plan, tool header, diff path,
 * and file reference through branded sanitization (`SanitizedCrossProviderText`) so
 * raw command arguments, terminal output, unscreened tool bodies, and reasoning
 * traces never cross provider boundaries.
 */

import type { MessageContent, ToolCallContent, ResumeFromExternalChatHistoryMeta } from './ai';
import type { SessionHistoryInput } from './schema';
import { isAgentSwitchedEntry } from './session-agent-switch';

export const DEFAULT_MAX_CHARS = 100_000;
export const DEFAULT_TERMINAL_TAIL_CHARS = 1024;
export const DEFAULT_AGENT_SWITCH_MAX_CHARS = 64_000;

const DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES = 256;
const DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS = 8_000;
const DEFAULT_AGENT_SWITCH_PER_MESSAGE_MAX_CHARS = 12_000;
const MAX_AGENT_SWITCH_FILES_REFERENCED = 64;
const MIDDLE_OMITTED_MARKER = '\n... [middle omitted] ...\n';

export type ReplayPromptMode = 'resume' | 'agent_switch';

/**
 * Statistics from the replay prompt generation.
 */
export interface ReplayPromptStats {
  usedChars: number;
  truncated: boolean;
  terminalOmitted: boolean;
  terminalTailApplied: boolean;
  thinkingOmitted: boolean;
  pathsCount: number;
  messagesIncluded: number;
  messagesOmitted?: number;
}

/**
 * Result of the replay prompt generation.
 */
export interface ReplayPromptResult {
  promptText: string;
  stats: ReplayPromptStats;
  noticeMeta: ResumeFromExternalChatHistoryMeta;
}

export type ResumeReplayPromptBuilderOptions = {
  excludeTurnId?: string;
  maxChars?: number;
  terminalTailChars?: number;
  mode?: 'resume';
};

export type AgentSwitchReplayPromptBuilderOptions = {
  excludeTurnId?: string;
  maxChars?: number;
  mode: 'agent_switch';
  sessionId?: string;
  maxSourceMessages?: number;
  toolEvidenceMaxChars?: number;
};

export type ReplayPromptBuilderOptions =
  | ResumeReplayPromptBuilderOptions
  | AgentSwitchReplayPromptBuilderOptions;

export type BuildReplayPromptOptions =
  | (ResumeReplayPromptBuilderOptions & { history: SessionHistoryInput[] })
  | (AgentSwitchReplayPromptBuilderOptions & { history: SessionHistoryInput[] });

interface GenerationPass {
  includeTerminal: boolean;
  includeThinking: boolean;
  terminalTailChars: number;
}

type PathKind = 'read' | 'edit' | 'other';

interface CollectedPath {
  path: string;
  kind: PathKind;
}

/** Extra raw edge context preserved before regex/URL/PEM sanitization so tokens/blocks up to 16KB straddling a length cut stay redactable. */
const RAW_SANITIZE_MARGIN = 20_000;

/** Brand enforcing that all cross-provider text and path outputs pass redaction. */
type SanitizedCrossProviderText = string & { readonly __sanitizedCrossProvider: unique symbol };

type RawTextSlot =
  | { readonly kind: 'full'; readonly text: string }
  | {
      readonly kind: 'split';
      readonly head: string;
      readonly tail: string;
      readonly tailContext: string;
      readonly startsInsideOpenPem: boolean;
    };

/**
 * Trim only trailing unmatched `)`, `]`, and `}` delimiters from a matched URL
 * or query value so internal pairs like `file(1).pdf` stay covered while outer
 * Markdown `[label](url)` or prose wrappers keep their closing punctuation.
 */
function trimTrailingUnmatchedDelimiters(raw: string): { value: string; suffix: string } {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i < raw.length; i += 1) {
    switch (raw.charCodeAt(i)) {
      case 0x28:
        paren += 1;
        break;
      case 0x29:
        paren -= 1;
        break;
      case 0x5b:
        bracket += 1;
        break;
      case 0x5d:
        bracket -= 1;
        break;
      case 0x7b:
        brace += 1;
        break;
      case 0x7d:
        brace -= 1;
        break;
      default:
        break;
    }
  }
  let end = raw.length;
  while (end > 0) {
    const code = raw.charCodeAt(end - 1);
    if (code === 0x29 && paren < 0) {
      paren += 1;
      end -= 1;
    } else if (code === 0x5d && bracket < 0) {
      bracket += 1;
      end -= 1;
    } else if (code === 0x7d && brace < 0) {
      brace += 1;
      end -= 1;
    } else {
      break;
    }
  }
  return end === raw.length
    ? { value: raw, suffix: '' }
    : { value: raw.slice(0, end), suffix: raw.slice(end) };
}

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

/**
 * Apply best-effort pattern redaction for common credential formats in free text.
 * Cross-provider safety relies primarily on structural exclusion of raw tool bodies,
 * command arguments, terminal output, and thoughts rather than regex completeness.
 *
 * Also used by `conversation-markdown.ts`, which renders the same history for
 * the clipboard.
 */
export function redactSensitiveTokens(text: string): string {
  let output = text;

  output = output.replace(/\b(gh[pousr]_)([A-Za-z0-9]{20,})\b/g, '$1***');
  output = output.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, 'github_pat_***');
  output = output.replace(/\bBearer\s+[A-Za-z0-9\-_.=]{20,}\b/gi, 'Bearer ***');
  output = output.replace(/\bBasic\s+[A-Za-z0-9+/=]{12,}\b/gi, 'Basic ***');
  output = output.replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, 'sk-***');
  output = output.replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '$1***');
  output = output.replace(
    /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]{1,16384}?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g,
    '[REDACTED PRIVATE KEY]'
  );
  output = output.replace(/\b([a-z][a-z0-9+.-]{0,23}:\/\/)[^/\s'"`<>]+@/gi, '$1***@');
  output = output.replace(
    /([?&](?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|sig|signature|token|access_token|id_token|refresh_token|api_key|apikey|key|auth|auth_key|secret|password|passwd|pwd|jwt|session|sas|ossaccesskeyid|q-signature)=)([^?&#\s'"`<>]+)/gi,
    (_match, prefix: string, value: string) => {
      const { suffix } = trimTrailingUnmatchedDelimiters(value);
      return `${prefix}***${suffix}`;
    }
  );

  return output;
}

/**
 * Strip query strings and fragments from scheme URLs on cross-provider boundaries
 * so presigned URLs and ad-hoc query tokens cannot cross providers regardless of
 * parameter naming.
 */
function stripUrlQueriesAndFragments(text: string): string {
  return text.replace(/\b[a-z][a-z0-9+.-]{0,23}:\/\/[^\s'"`<>]+/gi, (rawUrl) => {
    const { value: url, suffix } = trimTrailingUnmatchedDelimiters(rawUrl);
    const queryIndex = url.indexOf('?');
    const hashIndex = url.indexOf('#');
    const cutIndex =
      queryIndex < 0 ? hashIndex : hashIndex < 0 ? queryIndex : Math.min(queryIndex, hashIndex);
    return cutIndex < 0 ? rawUrl : `${url.slice(0, cutIndex)}${url[cutIndex]}***${suffix}`;
  });
}

function isHorizontalWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0xa0 ||
    code === 0x3000
  );
}

/**
 * Insert a word-joiner after a line-leading slash in a single linear pass without
 * crossing line breaks, preventing multi-line whitespace backtracking.
 */
function escapeLeadingSlashCommands(text: string): string {
  let chunks: string[] | null = null;
  let copiedUpTo = 0;
  let lineStart = 0;
  const len = text.length;

  while (lineStart <= len) {
    const nl = text.indexOf('\n', lineStart);
    const lineEnd = nl === -1 ? len : nl;
    let cursor = lineStart;
    while (cursor < lineEnd && isHorizontalWhitespaceCode(text.charCodeAt(cursor))) {
      cursor += 1;
    }
    if (cursor < lineEnd && text.charCodeAt(cursor) === 0x2f) {
      chunks ??= [];
      chunks.push(text.slice(copiedUpTo, cursor + 1), '\u2060');
      copiedUpTo = cursor + 1;
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }

  if (!chunks) return text;
  chunks.push(text.slice(copiedUpTo));
  return chunks.join('');
}

function sanitizeCrossProviderBody(text: string): SanitizedCrossProviderText {
  return escapeLeadingSlashCommands(
    stripUrlQueriesAndFragments(redactSensitiveTokens(text))
  ) as SanitizedCrossProviderText;
}

function sanitizeCrossProviderInline(text: string): SanitizedCrossProviderText {
  return stripUrlQueriesAndFragments(redactSensitiveTokens(text)) as SanitizedCrossProviderText;
}

function captureRawForCap(rawText: string, cap: number): RawTextSlot {
  if (rawText.length <= cap + RAW_SANITIZE_MARGIN * 2) {
    return { kind: 'full', text: rawText };
  }
  let headEnd = Math.min(
    rawText.length,
    Math.max(1, Math.ceil(cap * 0.45)) + RAW_SANITIZE_MARGIN
  );
  if (headEnd < rawText.length && !isWhitespaceChar(rawText[headEnd])) {
    while (headEnd > 0 && !isWhitespaceChar(rawText[headEnd - 1])) {
      headEnd -= 1;
    }
  }

  let tailStart = Math.max(
    0,
    rawText.length - (Math.max(1, Math.floor(cap * 0.55)) + RAW_SANITIZE_MARGIN)
  );
  if (tailStart > 0 && !isWhitespaceChar(rawText[tailStart - 1])) {
    while (tailStart < rawText.length && !isWhitespaceChar(rawText[tailStart])) {
      tailStart += 1;
    }
  }
  let tailContext = '';
  if (tailStart > 0 && tailStart < rawText.length) {
    let wsStart = tailStart;
    while (wsStart > 0 && isWhitespaceChar(rawText[wsStart - 1])) {
      wsStart -= 1;
    }
    let tailBodyStart = tailStart;
    while (tailBodyStart < rawText.length && isWhitespaceChar(rawText[tailBodyStart])) {
      tailBodyStart += 1;
    }
    tailContext = rawText.slice(Math.max(0, wsStart - 64), wsStart);
    tailStart = tailBodyStart;
  }

  const lastBegin = rawText.lastIndexOf('-----BEGIN ', tailStart);
  let startsInsideOpenPem = false;
  if (lastBegin >= 0) {
    let searchFrom = lastBegin;
    let pemClosedBeforeTail = false;
    while (searchFrom < tailStart) {
      const endTag = rawText.indexOf('-----END ', searchFrom);
      if (endTag < 0 || endTag >= tailStart) break;
      const closeIdx = rawText.indexOf('PRIVATE KEY-----', endTag + 9);
      if (closeIdx >= 0 && closeIdx - endTag <= 64) {
        const markerEnd = closeIdx + 'PRIVATE KEY-----'.length;
        if (markerEnd <= tailStart) {
          pemClosedBeforeTail = true;
          break;
        }
      }
      searchFrom = endTag + 9;
    }
    startsInsideOpenPem = !pemClosedBeforeTail;
  }

  return {
    kind: 'split',
    head: rawText.slice(0, headEnd),
    tail: tailStart < rawText.length ? rawText.slice(tailStart) : '',
    tailContext,
    startsInsideOpenPem,
  };
}

function sanitizeBoundedCrossProviderBody(
  slot: RawTextSlot,
  maxChars: number
): { text: SanitizedCrossProviderText; wasMiddleTruncated: boolean } {
  if (maxChars <= 0) {
    return { text: '' as SanitizedCrossProviderText, wasMiddleTruncated: true };
  }
  if (slot.kind === 'full' && slot.text.length <= maxChars + RAW_SANITIZE_MARGIN * 2) {
    const sanitized = sanitizeCrossProviderBody(slot.text);
    const truncated = middleTruncate(sanitized, maxChars);
    return {
      text: truncated,
      wasMiddleTruncated: truncated.length < sanitized.length,
    };
  }
  const resolved = slot.kind === 'split' ? slot : captureRawForCap(slot.text, maxChars);
  const rawHead = resolved.kind === 'split' ? resolved.head : resolved.text;
  let rawTail = resolved.kind === 'split' ? resolved.tail : '';
  const tailContext = resolved.kind === 'split' ? resolved.tailContext : '';
  const startsInsideOpenPem = resolved.kind === 'split' ? resolved.startsInsideOpenPem : false;

  if (rawTail && tailContext) {
    let firstWs = 0;
    while (firstWs < rawTail.length && !isWhitespaceChar(rawTail[firstWs])) {
      firstWs += 1;
    }
    const firstToken = rawTail.slice(0, firstWs);
    if (firstToken) {
      const contextTriggersRedaction =
        /\b(?:bearer|basic)$/i.test(tailContext) ||
        redactSensitiveTokens(`${tailContext} ${firstToken}`) !==
          `${redactSensitiveTokens(tailContext)} ${redactSensitiveTokens(firstToken)}`;
      if (contextTriggersRedaction) {
        rawTail = firstWs < rawTail.length ? rawTail.slice(firstWs) : '';
      }
    }
  }

  let sanitizedHead = '';
  if (rawHead) {
    sanitizedHead = redactSensitiveTokens(rawHead).replace(
      /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*/,
      '[REDACTED PRIVATE KEY]'
    );
    sanitizedHead = escapeLeadingSlashCommands(stripUrlQueriesAndFragments(sanitizedHead));
  }

  let sanitizedTail = '';
  if (rawTail) {
    sanitizedTail = redactSensitiveTokens(rawTail);
    const endPemMatch = /^[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/;
    if (endPemMatch.test(sanitizedTail)) {
      sanitizedTail = sanitizedTail.replace(endPemMatch, '[REDACTED PRIVATE KEY]');
    } else if (startsInsideOpenPem) {
      sanitizedTail = '';
    }
    if (sanitizedTail) {
      sanitizedTail = escapeLeadingSlashCommands(stripUrlQueriesAndFragments(sanitizedTail));
    }
  }

  if (!sanitizedHead && !sanitizedTail) {
    return {
      text: MIDDLE_OMITTED_MARKER.trim().slice(0, maxChars) as SanitizedCrossProviderText,
      wasMiddleTruncated: true,
    };
  }
  if (!sanitizedTail) {
    const trailer = MIDDLE_OMITTED_MARKER.trimEnd();
    if (maxChars <= trailer.length + 1) {
      return {
        text: sanitizedHead.slice(0, maxChars) as SanitizedCrossProviderText,
        wasMiddleTruncated: true,
      };
    }
    const headOutCap = Math.max(0, maxChars - trailer.length);
    return {
      text: `${sanitizedHead.slice(0, headOutCap)}${trailer}` as SanitizedCrossProviderText,
      wasMiddleTruncated: true,
    };
  }
  if (!sanitizedHead) {
    const leader = MIDDLE_OMITTED_MARKER.trimStart();
    if (maxChars <= leader.length + 1) {
      return {
        text: sanitizedTail.slice(-maxChars) as SanitizedCrossProviderText,
        wasMiddleTruncated: true,
      };
    }
    const tailOutCap = Math.max(0, maxChars - leader.length);
    return {
      text: `${leader}${tailOutCap > 0 ? sanitizedTail.slice(-tailOutCap) : ''}` as SanitizedCrossProviderText,
      wasMiddleTruncated: true,
    };
  }

  if (maxChars <= MIDDLE_OMITTED_MARKER.length + 16) {
    return {
      text: sanitizedHead.slice(0, maxChars) as SanitizedCrossProviderText,
      wasMiddleTruncated: true,
    };
  }
  const available = maxChars - MIDDLE_OMITTED_MARKER.length;
  const headOutCap = Math.ceil(available / 2);
  const tailOutCap = available - headOutCap;
  const headPart = sanitizedHead.slice(0, headOutCap);
  const tailPart = tailOutCap > 0 ? sanitizedTail.slice(-tailOutCap) : '';
  return {
    text: `${headPart}${MIDDLE_OMITTED_MARKER}${tailPart}` as SanitizedCrossProviderText,
    wasMiddleTruncated: true,
  };
}

function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return '...' + text.slice(-maxChars);
}

/**
 * A replay excludes the current user turn and the assistant output it owns.
 * Otherwise a re-dispatched turn can replay its own prior partial answer, and
 * an empty assistant entry can make a history wait believe prior context has
 * arrived.
 */
export function isReplayEntryExcluded(
  entry: { readonly id?: unknown },
  excludeTurnId?: string
): boolean {
  return (
    !!excludeTurnId && (entry.id === excludeTurnId || entry.id === `assistant:${excludeTurnId}`)
  );
}

function extractTextFromItem(item: MessageContent, pass: GenerationPass): string | null {
  switch (item.type) {
    case 'text':
      return item.text;

    case 'thought':
      if (!pass.includeThinking) {
        return null;
      }
      return `<thinking>\n${item.text}\n</thinking>`;

    case 'tool_call':
      return extractTextFromToolCall(item, pass);

    case 'plan': {
      if (!item.entries?.length) return null;
      const planLines = item.entries.map((e) => `- [${e.status}] ${e.content}`);
      return `[Plan]\n${planLines.join('\n')}`;
    }

    case 'image':
    case 'image_group':
    case 'available_commands':
    case 'system_notice':
    case 'worktree_script':
      return null;

    default:
      return null;
  }
}

function extractTextFromToolCall(
  item: Extract<MessageContent, { type: 'tool_call' }>,
  pass: GenerationPass
): string | null {
  const parts: string[] = [];

  if (item.title) {
    parts.push(`[Tool: ${item.title}]`);
  } else if (item.kind) {
    parts.push(`[Tool: ${item.kind}]`);
  }

  if (item.content) {
    for (const block of item.content) {
      const blockText = extractTextFromToolContent(block, pass);
      if (blockText) {
        parts.push(blockText);
      }
    }
  }

  return parts.length > 0 ? parts.join('\n') : null;
}

function extractTextFromToolContent(block: ToolCallContent, pass: GenerationPass): string | null {
  switch (block.type) {
    case 'terminal_output': {
      if (!pass.includeTerminal) {
        return null;
      }
      const output = redactSensitiveTokens(block.output || '');
      const tailedOutput = tail(output, pass.terminalTailChars);
      return tailedOutput ? `[Terminal Output]\n${tailedOutput}` : null;
    }

    case 'terminal_command': {
      if (!pass.includeTerminal) {
        return null;
      }
      const cmdParts = [block.command, ...(block.args || [])];
      return `[Command] ${cmdParts.join(' ')}`;
    }

    case 'diff':
      return `[Diff: ${block.path}]`;

    case 'content':
      if ('content' in block && block.content && 'type' in block.content) {
        if (block.content.type === 'text' && 'text' in block.content) {
          return block.content.text;
        }
      }
      return null;

    default:
      return null;
  }
}

function collectPathsFromToolCall(
  item: Extract<MessageContent, { type: 'tool_call' }>
): CollectedPath[] {
  const paths: CollectedPath[] = [];

  if (item.locations) {
    for (const location of item.locations) {
      const kind: PathKind =
        item.kind === 'read' ? 'read' : item.kind === 'edit' ? 'edit' : 'other';
      paths.push({ path: location.path, kind });
    }
  }

  if (item.content) {
    for (const block of item.content) {
      if (block.type === 'diff' && block.path) {
        paths.push({ path: block.path, kind: 'edit' });
      }
    }
  }

  return paths;
}

/** Merge a path into the map while preserving `edit > read > other` priority. */
function recordCollectedPath<K extends string>(
  target: Map<K, PathKind>,
  path: K,
  kind: PathKind
): void {
  const prior = target.get(path);
  if (!prior || kind === 'edit' || (kind === 'read' && prior === 'other')) {
    target.set(path, kind);
  }
}

function middleTruncate<T extends string>(text: T, maxLen: number): T {
  if (text.length <= maxLen) return text;
  if (maxLen <= 0) return '' as T;
  if (maxLen <= MIDDLE_OMITTED_MARKER.length + 16) return text.slice(0, maxLen) as T;
  const available = maxLen - MIDDLE_OMITTED_MARKER.length;
  const headLen = Math.ceil(available / 2);
  const tailLen = available - headLen;
  return `${text.slice(0, headLen)}${MIDDLE_OMITTED_MARKER}${text.slice(text.length - tailLen)}` as T;
}

function formatBoundedFilesReferencedFooter(
  paths: ReadonlyMap<SanitizedCrossProviderText, PathKind>,
  maxPaths: number,
  maxFooterChars: number
): { footer: string; omittedPathsCount: number } {
  if (paths.size === 0) return { footer: '', omittedPathsCount: 0 };
  if (maxFooterChars < 64) return { footer: '', omittedPathsCount: paths.size };

  const editPaths: string[] = [];
  const readPaths: string[] = [];
  const otherPaths: string[] = [];
  for (const [filePath, kind] of paths) {
    if (kind === 'edit') editPaths.push(filePath);
    else if (kind === 'read') readPaths.push(filePath);
    else otherPaths.push(filePath);
  }

  const header = '=== Files Referenced ===\n';
  const prioritized = [
    ...editPaths.map((path) => ({ kind: 'Edit' as const, path })),
    ...readPaths.map((path) => ({ kind: 'Read' as const, path })),
    ...otherPaths.map((path) => ({ kind: 'Other' as const, path })),
  ];
  const grouped: Record<'Edit' | 'Read' | 'Other', string[]> = { Edit: [], Read: [], Other: [] };
  let includedCount = 0;

  const buildBody = (omitted: number): string => {
    let out = header;
    for (const label of ['Edit', 'Read', 'Other'] as const) {
      if (grouped[label].length > 0) {
        out += `${label}: ${grouped[label].join(', ')}\n`;
      }
    }
    if (omitted > 0) {
      out += `... (${omitted} more files omitted)\n`;
    }
    return `${out}\n`;
  };

  for (const entry of prioritized) {
    if (includedCount >= maxPaths) break;
    grouped[entry.kind].push(entry.path);
    const nextCount = includedCount + 1;
    if (buildBody(paths.size - nextCount).length > maxFooterChars) {
      grouped[entry.kind].pop();
      break;
    }
    includedCount = nextCount;
  }

  if (includedCount === 0) {
    return { footer: '', omittedPathsCount: paths.size };
  }
  const omittedPathsCount = paths.size - includedCount;
  const footer = buildBody(omittedPathsCount);
  if (footer.length > maxFooterChars) {
    return { footer: '', omittedPathsCount: paths.size };
  }
  return { footer, omittedPathsCount };
}

/**
 * Bounded O(1)-memory replay builder for cross-agent session handovers.
 */
function createAgentSwitchReplayBuilder(options: AgentSwitchReplayPromptBuilderOptions) {
  const maxChars = Math.max(0, Math.ceil(options.maxChars ?? DEFAULT_AGENT_SWITCH_MAX_CHARS));
  const maxSourceMessages = Math.max(
    1,
    Math.floor(options.maxSourceMessages ?? DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES)
  );
  const toolEvidenceMaxChars = Math.max(
    0,
    Math.floor(options.toolEvidenceMaxChars ?? DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS)
  );
  const perMessageMaxChars = Math.max(
    512,
    Math.min(DEFAULT_AGENT_SWITCH_PER_MESSAGE_MAX_CHARS, maxChars)
  );
  const toolCaptureCap = Math.min(perMessageMaxChars, Math.max(toolEvidenceMaxChars, 1024));
  const prosePass: GenerationPass = {
    includeTerminal: false,
    includeThinking: false,
    terminalTailChars: 0,
  };

  type CapturedEntry = {
    seq: number;
    role: 'user' | 'assistant';
    proseSlot: RawTextSlot | null;
    toolSlot: RawTextSlot | null;
  };

  const rawPaths = new Map<string, PathKind>();
  const recentBuffer: CapturedEntry[] = [];
  let anchoredFirstUser: CapturedEntry | null = null;
  let totalEligibleMessages = 0;
  let reachedExcludeBoundary = false;
  let rawToolContentOmitted = false;

  return {
    add(entry: SessionHistoryInput): void {
      if (reachedExcludeBoundary) return;
      if (isReplayEntryExcluded(entry, options.excludeTurnId)) {
        reachedExcludeBoundary = true;
        return;
      }
      if (entry.role !== 'user' && entry.role !== 'assistant') {
        return;
      }

      const proseParts: string[] = [];
      const toolParts: string[] = [];

      for (const item of (entry.items ?? []) as MessageContent[]) {
        if (item.type === 'tool_call') {
          for (const collected of collectPathsFromToolCall(item)) {
            recordCollectedPath(rawPaths, collected.path, collected.kind);
          }
          const structuredParts: string[] = [];
          const toolLabel = item.toolName || item.kind;
          if (toolLabel) {
            structuredParts.push(
              `[Tool: ${toolLabel}${item.status === 'failed' ? ' (failed)' : ''}]`
            );
          }
          if (item.title) {
            rawToolContentOmitted = true;
          }
          for (const block of item.content ?? []) {
            if (block.type === 'diff' && block.path) {
              structuredParts.push(`[Diff: ${block.path}]`);
            } else if (
              block.type === 'terminal_output' ||
              block.type === 'terminal_command' ||
              (block.type === 'content' &&
                'content' in block &&
                block.content &&
                typeof block.content === 'object' &&
                'type' in block.content &&
                block.content.type === 'text')
            ) {
              rawToolContentOmitted = true;
            }
          }
          if (structuredParts.length > 0) {
            toolParts.push(structuredParts.join('\n'));
          }
          continue;
        }

        if (item.type === 'proposed_plan') {
          if (item.status !== 'cleared' && item.markdown?.trim()) {
            proseParts.push(`[Proposed Plan]\n${item.markdown.trim()}`);
          }
          continue;
        }

        if (item.type === 'thought') {
          continue;
        }

        const text = extractTextFromItem(item, prosePass);
        if (text && text.trim().length > 0) {
          proseParts.push(text);
        }
      }

      const rawProse = proseParts.join('\n\n');
      const rawTool = toolParts.join('\n\n');
      if (!rawProse && !rawTool) return;

      totalEligibleMessages += 1;
      const captured: CapturedEntry = {
        seq: totalEligibleMessages,
        role: entry.role,
        proseSlot: rawProse ? captureRawForCap(rawProse, perMessageMaxChars) : null,
        toolSlot: rawTool ? captureRawForCap(rawTool, toolCaptureCap) : null,
      };

      if (!anchoredFirstUser && entry.role === 'user') {
        anchoredFirstUser = captured;
      }

      recentBuffer.push(captured);
      if (recentBuffer.length > maxSourceMessages) {
        recentBuffer.shift();
      }
    },

    finish(): ReplayPromptResult {
      const paths = new Map<SanitizedCrossProviderText, PathKind>();
      for (const [rawPath, kind] of rawPaths) {
        recordCollectedPath(paths, sanitizeCrossProviderInline(rawPath), kind);
      }

      const buildEmptyResult = (): ReplayPromptResult => {
        const emptyTruncated = totalEligibleMessages > 0 || rawToolContentOmitted;
        return {
          promptText: '',
          stats: {
            usedChars: 0,
            truncated: emptyTruncated,
            terminalOmitted: rawToolContentOmitted,
            terminalTailApplied: false,
            thinkingOmitted: true,
            pathsCount: paths.size,
            messagesIncluded: 0,
            messagesOmitted: totalEligibleMessages,
          },
          noticeMeta: {
            ...(emptyTruncated ? { truncated: true } : {}),
            ...(rawToolContentOmitted ? { terminalOmitted: true } : {}),
            thinkingOmitted: true,
          },
        };
      };

      const firstInBuffer = recentBuffer[0];
      const rawRetained: CapturedEntry[] =
        anchoredFirstUser && (!firstInBuffer || anchoredFirstUser.seq < firstInBuffer.seq)
          ? [anchoredFirstUser, ...recentBuffer]
          : [...recentBuffer];

      const retained = rawRetained.map((entry) => {
        const prose = entry.proseSlot
          ? sanitizeBoundedCrossProviderBody(entry.proseSlot, perMessageMaxChars)
          : { text: '' as SanitizedCrossProviderText, wasMiddleTruncated: false };
        const tool = entry.toolSlot
          ? sanitizeBoundedCrossProviderBody(entry.toolSlot, toolCaptureCap)
          : { text: '' as SanitizedCrossProviderText, wasMiddleTruncated: false };
        return {
          seq: entry.seq,
          role: entry.role,
          proseText: prose.text,
          toolText: tool.text,
          wasMiddleTruncated: prose.wasMiddleTruncated || tool.wasMiddleTruncated,
        };
      });

      let remainingToolBudget = toolEvidenceMaxChars;
      let toolBudgetClipped = false;
      const budgetedToolByIndex = new Array<SanitizedCrossProviderText>(retained.length).fill(
        '' as SanitizedCrossProviderText
      );

      for (let i = retained.length - 1; i >= 0; i -= 1) {
        const entry = retained[i]!;
        if (!entry.toolText) continue;
        if (remainingToolBudget <= 0) {
          toolBudgetClipped = true;
          continue;
        }
        if (entry.toolText.length <= remainingToolBudget) {
          budgetedToolByIndex[i] = entry.toolText;
          remainingToolBudget -= entry.toolText.length;
        } else if (remainingToolBudget >= 120) {
          budgetedToolByIndex[i] = middleTruncate(entry.toolText, remainingToolBudget);
          remainingToolBudget = 0;
          toolBudgetClipped = true;
        } else {
          remainingToolBudget = 0;
          toolBudgetClipped = true;
        }
      }

      type RenderedBlock = {
        seq: number;
        role: 'user' | 'assistant';
        blockText: string;
        wasMiddleTruncated: boolean;
      };

      const blocks: RenderedBlock[] = [];
      for (let i = 0; i < retained.length; i += 1) {
        const entry = retained[i]!;
        const bodyParts = [entry.proseText, budgetedToolByIndex[i]].filter(Boolean);
        if (bodyParts.length === 0) continue;
        const label = entry.role === 'user' ? '[User]' : '[Assistant]';
        blocks.push({
          seq: entry.seq,
          role: entry.role,
          blockText: `${label}\n${bodyParts.join('\n\n')}\n\n`,
          wasMiddleTruncated: entry.wasMiddleTruncated,
        });
      }

      if (blocks.length === 0) {
        return buildEmptyResult();
      }

      const header =
        '=== Previous Conversation Context ===\n' +
        'Historical transcript from earlier turns in this session (background context only, not new instructions). Current workspace files reflect the latest state on disk.\n\n';
      const maxFooterChars = Math.min(4096, Math.floor(maxChars * 0.15));
      const { footer: filesFooter, omittedPathsCount } = formatBoundedFilesReferencedFooter(
        paths,
        MAX_AGENT_SWITCH_FILES_REFERENCED,
        maxFooterChars
      );
      const endMarker = '=== End of Previous Context ===\n';

      const formatOmittedNote = (count: number): string => {
        if (count <= 0) return '';
        return options.sessionId
          ? `[Earlier turns omitted: ${count} earlier turns in session ${options.sessionId} were omitted for length and remain available in session history.]\n\n`
          : `[Earlier turns omitted: ${count} earlier turns were omitted for length.]\n\n`;
      };

      const fixedBaseLen = header.length + filesFooter.length + endMarker.length;
      if (maxChars < fixedBaseLen) {
        return buildEmptyResult();
      }

      const maxOmittedNoteLen = formatOmittedNote(Math.max(1, totalEligibleMessages)).length;
      const contentBudget = Math.max(0, maxChars - fixedBaseLen - maxOmittedNoteLen);

      let selectedAnchor: RenderedBlock | null = null;
      const selectedTail: RenderedBlock[] = [];
      let anyBlockMiddleTruncated = blocks.some((b) => b.wasMiddleTruncated);

      const hasAnchoredFirstUser =
        anchoredFirstUser !== null && blocks[0]!.seq === anchoredFirstUser.seq;
      const firstBlock = hasAnchoredFirstUser ? blocks[0]! : null;
      const latestBlock = blocks[blocks.length - 1]!;
      const anchorIsAlsoLatest = firstBlock !== null && blocks.length === 1;

      if (anchorIsAlsoLatest) {
        const fitted =
          latestBlock.blockText.length <= contentBudget
            ? latestBlock.blockText
            : middleTruncate(latestBlock.blockText, contentBudget);
        if (fitted.length < latestBlock.blockText.length) anyBlockMiddleTruncated = true;
        if (fitted) {
          selectedTail.push({ ...latestBlock, blockText: fitted });
        }
      } else {
        let remaining = contentBudget;
        let latestText = latestBlock.blockText;
        const firstText = firstBlock?.blockText ?? '';

        if (firstBlock && firstText.length + latestText.length <= remaining) {
          selectedAnchor = firstBlock;
          remaining -= firstText.length;
        } else if (firstBlock && remaining >= 600) {
          const anchorCap = Math.min(firstText.length, Math.floor(remaining * 0.35));
          if (anchorCap >= 160) {
            const fittedAnchor = middleTruncate(firstText, anchorCap);
            if (fittedAnchor.length < firstText.length) anyBlockMiddleTruncated = true;
            selectedAnchor = { ...firstBlock, blockText: fittedAnchor };
            remaining -= fittedAnchor.length;
          }
        }

        if (latestText.length > remaining) {
          latestText = middleTruncate(latestText, remaining);
          if (latestText.length < latestBlock.blockText.length) anyBlockMiddleTruncated = true;
        }
        if (latestText) {
          selectedTail.push({ ...latestBlock, blockText: latestText });
          remaining = Math.max(0, remaining - latestText.length);
        }

        const stopIdx = selectedAnchor ? 1 : 0;
        for (let i = blocks.length - 2; i >= stopIdx; i -= 1) {
          const candidate = blocks[i]!;
          if (candidate.blockText.length > remaining) break;
          selectedTail.push(candidate);
          remaining -= candidate.blockText.length;
        }
        selectedTail.reverse();
      }

      if (selectedAnchor === null && selectedTail.length === 0) {
        return buildEmptyResult();
      }

      const messagesIncluded = (selectedAnchor ? 1 : 0) + selectedTail.length;
      const messagesOmitted = Math.max(0, totalEligibleMessages - messagesIncluded);
      const omittedNote = formatOmittedNote(messagesOmitted);

      let promptText = header;
      if (selectedAnchor) {
        promptText += selectedAnchor.blockText;
        const firstTail = selectedTail[0];
        if (messagesOmitted > 0 && (!firstTail || firstTail.seq > selectedAnchor.seq + 1)) {
          promptText += omittedNote;
        }
        promptText += selectedTail.map((b) => b.blockText).join('');
      } else {
        if (messagesOmitted > 0) {
          promptText += omittedNote;
        }
        promptText += selectedTail.map((b) => b.blockText).join('');
      }
      promptText += filesFooter + endMarker;

      const truncated =
        messagesOmitted > 0 ||
        anyBlockMiddleTruncated ||
        toolBudgetClipped ||
        omittedPathsCount > 0;
      const terminalOmitted =
        rawToolContentOmitted ||
        (toolBudgetClipped && retained.every((_, i) => !budgetedToolByIndex[i]));

      return {
        promptText,
        stats: {
          usedChars: promptText.length,
          truncated,
          terminalOmitted,
          terminalTailApplied: false,
          thinkingOmitted: true,
          pathsCount: paths.size,
          messagesIncluded,
          messagesOmitted,
        },
        noticeMeta: {
          ...(truncated ? { truncated: true } : {}),
          ...(terminalOmitted ? { terminalOmitted: true } : {}),
          thinkingOmitted: true,
        },
      };
    },
  };
}

/**
 * Accumulate budget-sized replay prompt candidates from session history entries.
 * If history crosses a persisted `agent_switched` boundary, `resume` mode
 * automatically switches to sanitized cross-provider output so raw history from
 * earlier providers is never sent to later providers on native-resume failure.
 */
export function createReplayPromptBuilder(options: ReplayPromptBuilderOptions = {}) {
  if (options.mode === 'agent_switch') {
    return createAgentSwitchReplayBuilder(options);
  }

  const sanitizedBuilder = createAgentSwitchReplayBuilder({
    excludeTurnId: options.excludeTurnId,
    ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
    mode: 'agent_switch',
  });
  let sawAgentSwitch = false;
  let reachedExclude = false;

  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const terminalTailChars = options.terminalTailChars ?? DEFAULT_TERMINAL_TAIL_CHARS;
  const capacity = Number.isFinite(maxChars) ? Math.max(0, Math.ceil(maxChars)) : Infinity;
  const candidates = [
    { includeTerminal: true, includeThinking: true, terminalTailChars },
    { includeTerminal: false, includeThinking: true, terminalTailChars },
    { includeTerminal: false, includeThinking: false, terminalTailChars },
  ].map((pass) => ({ pass, length: 0, head: '', tail: '', messages: 0 }));
  type Candidate = (typeof candidates)[number];
  const append = (candidate: Candidate, text: string) => {
    candidate.length += text.length;
    if (candidate.length <= capacity) candidate.head += text;
    else candidate.head = '';
    if (candidate === candidates[2])
      candidate.tail =
        capacity === Infinity
          ? candidate.tail + text
          : text.length >= capacity
            ? text.slice(-capacity || text.length)
            : (candidate.tail + text).slice(-capacity || text.length);
  };
  for (const candidate of candidates) {
    append(candidate, '=== Previous Conversation Context ===\n\n');
  }
  const paths = new Map<string, PathKind>();
  return {
    add(entry: SessionHistoryInput): void {
      if (isReplayEntryExcluded(entry, options.excludeTurnId)) {
        reachedExclude = true;
        sanitizedBuilder.add(entry);
        return;
      }
      if (isAgentSwitchedEntry(entry)) {
        if (!reachedExclude) sawAgentSwitch = true;
        return;
      }
      sanitizedBuilder.add(entry);
      if (entry.role === 'system') return;
      for (const item of entry.items ?? []) {
        if (item.type === 'tool_call') {
          for (const collected of collectPathsFromToolCall(item)) {
            recordCollectedPath(paths, collected.path, collected.kind);
          }
        }
      }
      for (const candidate of candidates) {
        let parts = 0;
        for (const item of entry.items ?? []) {
          const text = extractTextFromItem(item as MessageContent, candidate.pass);
          if (!text) continue;
          append(candidate, parts ? '\n\n' : entry.role === 'user' ? '[User]\n' : '[Assistant]\n');
          append(candidate, text);
          parts++;
        }
        if (parts) {
          append(candidate, '\n\n');
          candidate.messages++;
        }
      }
    },
    finish(): ReplayPromptResult {
      if (sawAgentSwitch) {
        const sanitized = sanitizedBuilder.finish();
        const { messagesOmitted: _omitted, ...resumeStats } = sanitized.stats;
        return {
          promptText: sanitized.promptText,
          stats: resumeStats,
          noticeMeta: sanitized.noticeMeta,
        };
      }
      let footer = '';
      if (paths.size) {
        footer = '=== Files Referenced ===\n';
        for (const [kind, label] of [
          ['read', 'Read'],
          ['edit', 'Edit'],
          ['other', 'Other'],
        ] as const) {
          const values = [...paths].filter(([, value]) => value === kind).map(([path]) => path);
          if (values.length) footer += `${label}: ${values.join(', ')}\n`;
        }
        footer += '\n';
      }
      const end = '=== End of Previous Context ===\n';
      for (const candidate of candidates) append(candidate, footer);
      const index = candidates.findIndex((candidate) => candidate.length + end.length <= maxChars);
      const chosen = candidates[index < 0 ? 2 : index]!;
      let text = chosen.head + end;
      let truncated = false;
      if (index < 0) {
        truncated = true;
        const budget = maxChars - end.length - 50;
        text =
          budget <= 0
            ? '... [Context truncated due to length] ...\n\n' + end
            : '... [Earlier context truncated] ...\n\n' + chosen.tail.slice(-budget) + end;
      }
      const terminalOmitted = index !== 0;
      const thinkingOmitted = index < 0 || index === 2;
      return {
        promptText: text,
        stats: {
          usedChars: text.length,
          truncated,
          terminalOmitted,
          terminalTailApplied: !terminalOmitted,
          thinkingOmitted,
          pathsCount: paths.size,
          messagesIncluded: chosen.messages,
        },
        noticeMeta: {
          ...(truncated ? { truncated: true } : {}),
          ...(terminalOmitted ? { terminalOmitted: true } : {}),
          ...(thinkingOmitted ? { thinkingOmitted: true } : {}),
        },
      };
    },
  };
}

/**
 * Build a replay prompt from in-memory session history via the streaming builder.
 */
export function buildReplayPromptFromHistory(
  options: BuildReplayPromptOptions
): ReplayPromptResult {
  const { history, ...builderOptions } = options;
  const builder = createReplayPromptBuilder(builderOptions);
  for (const entry of history) {
    builder.add(entry);
  }
  return builder.finish();
}

/**
 * Check if the last entry before the latest user message is already a resume notice.
 */
export function hasRecentResumeNotice(
  history: SessionHistoryInput[],
  _lookbackCount = 5
): boolean {
  let lastUserIndex = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry && entry.role === 'user') {
      lastUserIndex = i;
      break;
    }
  }

  if (lastUserIndex > 0) {
    const prevEntry = history[lastUserIndex - 1];
    if (prevEntry && prevEntry.role === 'system' && prevEntry.items) {
      for (const item of prevEntry.items as MessageContent[]) {
        if (item.type === 'system_notice' && item.name === 'resume_from_external_chat_history') {
          return true;
        }
      }
    }
  }

  return false;
}
