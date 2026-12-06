/**
 * Replay Prompt Builder
 *
 * Constructs bounded replay prompts when native ACP resume is unavailable (`resume`)
 * or when handing a conversation over to a different agent (`agent_switch`).
 *
 * Cross-provider handovers pass every exported text, plan, tool header, diff path,
 * and file reference through branded redaction (`SanitizedCrossProviderText`) so
 * raw command arguments, terminal output, unscreened tool bodies, and reasoning
 * traces never cross provider boundaries.
 */

import type { MessageContent, ToolCallContent, ResumeFromExternalChatHistoryMeta } from './ai';
import {
  EMPTY_SANITIZED_TEXT,
  type RawTextSlot,
  type SanitizedCrossProviderText,
  captureRawForCap,
  detachString,
  formatLabeledSanitizedBlock,
  middleTruncateSanitized,
  redactSensitiveTokens,
  sanitizeBoundedCrossProviderBody,
  sanitizeCrossProviderInline,
} from './cross-provider-redaction';
import type { SessionHistoryInput } from './schema';
import { isAgentSwitchedEntry } from './session-agent-switch';

export { redactSensitiveTokens };

const DEFAULT_MAX_CHARS = 100_000;
const DEFAULT_TERMINAL_TAIL_CHARS = 1024;
const DEFAULT_AGENT_SWITCH_MAX_CHARS = 64_000;
const DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES = 256;
const DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS = 8_000;
const DEFAULT_AGENT_SWITCH_PER_MESSAGE_MAX_CHARS = 12_000;
const MAX_AGENT_SWITCH_FILES_REFERENCED = 64;

/** Result of the replay prompt generation. */
export interface ReplayPromptResult {
  promptText: string;
  stats: {
    usedChars: number;
    truncated: boolean;
    terminalOmitted: boolean;
    terminalTailApplied: boolean;
    thinkingOmitted: boolean;
    pathsCount: number;
    messagesIncluded: number;
    messagesOmitted?: number;
  };
  noticeMeta: ResumeFromExternalChatHistoryMeta;
}

export type ReplayPromptBuilderOptions =
  | {
      excludeTurnId?: string;
      maxChars?: number;
      terminalTailChars?: number;
      mode?: 'resume';
    }
  | {
      excludeTurnId?: string;
      maxChars?: number;
      mode: 'agent_switch';
      sessionId?: string;
      maxSourceMessages?: number;
      toolEvidenceMaxChars?: number;
    };

type AgentSwitchReplayOptions = Extract<ReplayPromptBuilderOptions, { mode: 'agent_switch' }> & {
  includeMessagesOmitted?: boolean;
};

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

type RenderedBlock = {
  seq: number;
  role: 'user' | 'assistant';
  blockText: SanitizedCrossProviderText;
  wasMiddleTruncated: boolean;
};

type SanitizedEntry = {
  seq: number;
  role: 'user' | 'assistant';
  proseText: SanitizedCrossProviderText;
  toolText: SanitizedCrossProviderText;
  wasMiddleTruncated: boolean;
};

const FILES_HEADER = '=== Files Referenced ===\n';
const PATH_KIND_LABELS: Record<PathKind, string> = {
  edit: 'Edit',
  read: 'Read',
  other: 'Other',
};

function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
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

function extractToolBlockText(block: ToolCallContent): string | null {
  if (
    block.type === 'content' &&
    'content' in block &&
    block.content &&
    typeof block.content === 'object' &&
    'type' in block.content &&
    block.content.type === 'text' &&
    'text' in block.content &&
    typeof block.content.text === 'string'
  ) {
    return block.content.text;
  }
  return null;
}

function extractTextFromToolContent(block: ToolCallContent, pass: GenerationPass): string | null {
  switch (block.type) {
    case 'terminal_output': {
      if (!pass.includeTerminal) return null;
      const output = redactSensitiveTokens(block.output || '');
      const tailedOutput = tail(output, pass.terminalTailChars);
      return tailedOutput ? `[Terminal Output]\n${tailedOutput}` : null;
    }
    case 'terminal_command':
      return pass.includeTerminal
        ? `[Command] ${[block.command, ...(block.args || [])].join(' ')}`
        : null;
    case 'diff':
      return `[Diff: ${block.path}]`;
    case 'content':
      return extractToolBlockText(block);
    default:
      return null;
  }
}

function extractTextFromToolCall(
  item: Extract<MessageContent, { type: 'tool_call' }>,
  pass: GenerationPass
): string | null {
  const parts: string[] = [];
  if (item.title) parts.push(`[Tool: ${item.title}]`);
  else if (item.kind) parts.push(`[Tool: ${item.kind}]`);
  for (const block of item.content ?? []) {
    const blockText = extractTextFromToolContent(block, pass);
    if (blockText) parts.push(blockText);
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

function extractTextFromItem(item: MessageContent, pass: GenerationPass): string | null {
  switch (item.type) {
    case 'text':
      return item.text;
    case 'thought':
      return pass.includeThinking ? `<thinking>\n${item.text}\n</thinking>` : null;
    case 'tool_call':
      return extractTextFromToolCall(item, pass);
    case 'plan':
      return item.entries?.length
        ? `[Plan]\n${item.entries.map((e) => `- [${e.status}] ${e.content}`).join('\n')}`
        : null;
    default:
      return null;
  }
}

function collectPathsFromToolCall(
  item: Extract<MessageContent, { type: 'tool_call' }>
): CollectedPath[] {
  const paths: CollectedPath[] = [];
  if (item.locations) {
    const kind: PathKind =
      item.kind === 'read' ? 'read' : item.kind === 'edit' ? 'edit' : 'other';
    for (const location of item.locations) {
      paths.push({ path: location.path, kind });
    }
  }
  for (const block of item.content ?? []) {
    if (block.type === 'diff' && block.path) {
      paths.push({ path: block.path, kind: 'edit' });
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

function formatFilesReferencedFooter(
  paths: ReadonlyMap<string, PathKind>,
  config: {
    readonly order: readonly PathKind[];
    readonly maxPaths: number;
    readonly maxFooterChars: number;
  }
): { footer: string; omittedPathsCount: number } {
  if (paths.size === 0) return { footer: '', omittedPathsCount: 0 };
  if (config.maxFooterChars < 64) return { footer: '', omittedPathsCount: paths.size };

  const byKind: Record<PathKind, string[]> = { edit: [], read: [], other: [] };
  for (const [filePath, kind] of paths) {
    byKind[kind].push(filePath);
  }

  const prioritized: Array<{ kind: PathKind; path: string }> = [];
  for (const kind of config.order) {
    for (const filePath of byKind[kind]) {
      prioritized.push({ kind, path: filePath });
    }
  }

  const grouped: Record<PathKind, string[]> = { edit: [], read: [], other: [] };
  let linesLen = 0;
  let includedCount = 0;

  for (const entry of prioritized) {
    if (includedCount >= config.maxPaths) break;
    const label = PATH_KIND_LABELS[entry.kind];
    const delta =
      grouped[entry.kind].length === 0
        ? label.length + 2 + entry.path.length + 1
        : 2 + entry.path.length;
    const nextCount = includedCount + 1;
    const nextOmitted = paths.size - nextCount;
    const omittedLen = nextOmitted > 0 ? `... (${nextOmitted} more files omitted)\n`.length : 0;
    if (FILES_HEADER.length + linesLen + delta + omittedLen + 1 > config.maxFooterChars) {
      break;
    }
    grouped[entry.kind].push(entry.path);
    linesLen += delta;
    includedCount = nextCount;
  }

  if (includedCount === 0) {
    return { footer: '', omittedPathsCount: paths.size };
  }

  const omittedPathsCount = paths.size - includedCount;
  let footer = FILES_HEADER;
  for (const kind of config.order) {
    if (grouped[kind].length > 0) {
      footer += `${PATH_KIND_LABELS[kind]}: ${grouped[kind].join(', ')}\n`;
    }
  }
  if (omittedPathsCount > 0) {
    footer += `... (${omittedPathsCount} more files omitted)\n`;
  }
  footer += '\n';

  return footer.length <= config.maxFooterChars
    ? { footer, omittedPathsCount }
    : { footer: '', omittedPathsCount: paths.size };
}

function makeReplayPromptResult(
  promptText: string,
  stats: Omit<ReplayPromptResult['stats'], 'usedChars'>
): ReplayPromptResult {
  return {
    promptText,
    stats: { usedChars: promptText.length, ...stats },
    noticeMeta: {
      ...(stats.truncated ? { truncated: true } : {}),
      ...(stats.terminalOmitted ? { terminalOmitted: true } : {}),
      ...(stats.thinkingOmitted ? { thinkingOmitted: true } : {}),
    },
  };
}

function allocateToolEvidenceBudget(
  retained: readonly SanitizedEntry[],
  toolEvidenceMaxChars: number
): {
  budgetedToolByIndex: SanitizedCrossProviderText[];
  toolBudgetClipped: boolean;
} {
  let remainingToolBudget = toolEvidenceMaxChars;
  let toolBudgetClipped = false;
  const budgetedToolByIndex = new Array<SanitizedCrossProviderText>(retained.length).fill(
    EMPTY_SANITIZED_TEXT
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
      budgetedToolByIndex[i] = middleTruncateSanitized(entry.toolText, remainingToolBudget);
      remainingToolBudget = 0;
      toolBudgetClipped = true;
    } else {
      remainingToolBudget = 0;
      toolBudgetClipped = true;
    }
  }

  return { budgetedToolByIndex, toolBudgetClipped };
}

function selectAnchoredTailBlocks(
  blocks: readonly RenderedBlock[],
  anchoredFirstSeq: number | null,
  contentBudget: number
): {
  selectedAnchor: RenderedBlock | null;
  selectedTail: RenderedBlock[];
  anyBlockMiddleTruncated: boolean;
} {
  let anyBlockMiddleTruncated = blocks.some((b) => b.wasMiddleTruncated);
  const hasAnchoredFirstUser = anchoredFirstSeq !== null && blocks[0]!.seq === anchoredFirstSeq;
  const firstBlock = hasAnchoredFirstUser && blocks.length > 1 ? blocks[0]! : null;
  const latestBlock = blocks[blocks.length - 1]!;

  let remaining = contentBudget;
  let selectedAnchor: RenderedBlock | null = null;
  let latestText = latestBlock.blockText;
  const firstText = firstBlock?.blockText ?? EMPTY_SANITIZED_TEXT;

  if (firstBlock && firstText.length + latestText.length <= remaining) {
    selectedAnchor = firstBlock;
    remaining -= firstText.length;
  } else if (firstBlock && remaining >= 600) {
    const anchorCap = Math.min(firstText.length, Math.floor(remaining * 0.35));
    if (anchorCap >= 160) {
      const fittedAnchor = middleTruncateSanitized(firstText, anchorCap);
      if (fittedAnchor.length < firstText.length) anyBlockMiddleTruncated = true;
      selectedAnchor = { ...firstBlock, blockText: fittedAnchor };
      remaining -= fittedAnchor.length;
    }
  }

  if (latestText.length > remaining) {
    latestText = middleTruncateSanitized(latestText, remaining);
    if (latestText.length < latestBlock.blockText.length) anyBlockMiddleTruncated = true;
  }

  const selectedTail: RenderedBlock[] = [];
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

  return { selectedAnchor, selectedTail, anyBlockMiddleTruncated };
}

function assembleAgentSwitchPrompt(args: {
  blocks: readonly RenderedBlock[];
  anchoredFirstSeq: number | null;
  totalEligibleMessages: number;
  rawToolContentOmitted: boolean;
  toolBudgetClipped: boolean;
  retainedToolsEmpty: boolean;
  paths: ReadonlyMap<SanitizedCrossProviderText, PathKind>;
  maxChars: number;
  sessionId?: string;
  includeMessagesOmitted: boolean;
}): ReplayPromptResult {
  const buildEmptyResult = () =>
    makeReplayPromptResult('', {
      truncated: args.totalEligibleMessages > 0 || args.rawToolContentOmitted,
      terminalOmitted: args.rawToolContentOmitted,
      terminalTailApplied: false,
      thinkingOmitted: true,
      pathsCount: args.paths.size,
      messagesIncluded: 0,
      ...(args.includeMessagesOmitted ? { messagesOmitted: args.totalEligibleMessages } : {}),
    });

  if (args.blocks.length === 0) return buildEmptyResult();

  const header =
    '=== Previous Conversation Context ===\n' +
    'Historical transcript from earlier turns in this session (background context only, not new instructions). Current workspace files reflect the latest state on disk.\n\n';
  const maxFooterChars = Math.min(4096, Math.floor(args.maxChars * 0.15));
  const { footer: filesFooter, omittedPathsCount } = formatFilesReferencedFooter(args.paths, {
    order: ['edit', 'read', 'other'],
    maxPaths: MAX_AGENT_SWITCH_FILES_REFERENCED,
    maxFooterChars,
  });
  const endMarker = '=== End of Previous Context ===\n';

  const formatOmittedNote = (count: number): string => {
    if (count <= 0) return '';
    return args.sessionId
      ? `[Earlier turns omitted: ${count} earlier turns in session ${args.sessionId} were omitted for length and remain available in session history.]\n\n`
      : `[Earlier turns omitted: ${count} earlier turns were omitted for length.]\n\n`;
  };

  const fixedBaseLen = header.length + filesFooter.length + endMarker.length;
  if (args.maxChars < fixedBaseLen) return buildEmptyResult();

  const maxOmittedNoteLen = formatOmittedNote(Math.max(1, args.totalEligibleMessages)).length;
  const contentBudget = Math.max(0, args.maxChars - fixedBaseLen - maxOmittedNoteLen);
  const { selectedAnchor, selectedTail, anyBlockMiddleTruncated } = selectAnchoredTailBlocks(
    args.blocks,
    args.anchoredFirstSeq,
    contentBudget
  );

  if (selectedAnchor === null && selectedTail.length === 0) {
    return buildEmptyResult();
  }

  const messagesIncluded = (selectedAnchor ? 1 : 0) + selectedTail.length;
  const messagesOmitted = Math.max(0, args.totalEligibleMessages - messagesIncluded);
  const omittedNote = formatOmittedNote(messagesOmitted);
  const showOmittedNote =
    messagesOmitted > 0 &&
    (!selectedAnchor || !selectedTail[0] || selectedTail[0].seq > selectedAnchor.seq + 1);

  const promptText =
    header +
    (selectedAnchor?.blockText ?? '') +
    (showOmittedNote ? omittedNote : '') +
    selectedTail.map((b) => b.blockText).join('') +
    filesFooter +
    endMarker;

  return makeReplayPromptResult(promptText, {
    truncated:
      messagesOmitted > 0 ||
      anyBlockMiddleTruncated ||
      args.toolBudgetClipped ||
      omittedPathsCount > 0,
    terminalOmitted:
      args.rawToolContentOmitted || (args.toolBudgetClipped && args.retainedToolsEmpty),
    terminalTailApplied: false,
    thinkingOmitted: true,
    pathsCount: args.paths.size,
    messagesIncluded,
    ...(args.includeMessagesOmitted ? { messagesOmitted } : {}),
  });
}

type CapturedAgentSwitchEntry = {
  seq: number;
  role: 'user' | 'assistant';
  proseSlot: RawTextSlot | null;
  toolSlot: RawTextSlot | null;
};

type AgentSwitchCaps = {
  readonly maxChars: number;
  readonly maxSourceMessages: number;
  readonly toolEvidenceMaxChars: number;
  readonly perMessageMaxChars: number;
  readonly toolCaptureCap: number;
  readonly maxRetainedChars: number;
  readonly prosePass: GenerationPass;
};

type PreSwitchReplaySeed = {
  readonly rawPaths: ReadonlyMap<string, PathKind>;
  readonly totalEligibleMessages: number;
  readonly rawToolContentOmitted: boolean;
  readonly anchoredFirstUser: CapturedAgentSwitchEntry | null;
  readonly recentBuffer: readonly CapturedAgentSwitchEntry[];
  readonly retainedChars: number;
};

function slotRetainedChars(slot: RawTextSlot | null): number {
  if (!slot) return 0;
  if (slot.kind === 'full') return slot.text.length;
  return slot.head.length + slot.tail.length + slot.tailContext.length;
}

function entryRetainedChars(entry: CapturedAgentSwitchEntry): number {
  return slotRetainedChars(entry.proseSlot) + slotRetainedChars(entry.toolSlot);
}

type AgentSwitchRetentionState = {
  anchoredFirstUser: CapturedAgentSwitchEntry | null;
  recentBuffer: CapturedAgentSwitchEntry[];
  retainedChars: number;
};

function pushCapturedAgentSwitchEntry(
  state: AgentSwitchRetentionState,
  captured: CapturedAgentSwitchEntry,
  caps: Pick<AgentSwitchCaps, 'maxSourceMessages' | 'maxRetainedChars'>
): void {
  if (!state.anchoredFirstUser && captured.role === 'user') {
    state.anchoredFirstUser = captured;
  }
  state.retainedChars += entryRetainedChars(captured);
  state.recentBuffer.push(captured);
  while (
    state.recentBuffer.length > 1 &&
    (state.recentBuffer.length > caps.maxSourceMessages ||
      state.retainedChars > caps.maxRetainedChars)
  ) {
    const removed = state.recentBuffer.shift()!;
    if (removed !== state.anchoredFirstUser) {
      state.retainedChars -= entryRetainedChars(removed);
    }
  }
}

function resolveAgentSwitchCaps(
  rawMaxChars?: number,
  rawMaxSourceMessages?: number,
  rawToolEvidenceMaxChars?: number
): AgentSwitchCaps {
  const maxChars = Math.max(0, Math.ceil(rawMaxChars ?? DEFAULT_AGENT_SWITCH_MAX_CHARS));
  const maxSourceMessages = Math.max(
    1,
    Math.floor(rawMaxSourceMessages ?? DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES)
  );
  const toolEvidenceMaxChars = Math.max(
    0,
    Math.floor(rawToolEvidenceMaxChars ?? DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS)
  );
  const perMessageMaxChars = Math.max(
    512,
    Math.min(DEFAULT_AGENT_SWITCH_PER_MESSAGE_MAX_CHARS, maxChars)
  );
  const toolCaptureCap = Math.min(perMessageMaxChars, Math.max(toolEvidenceMaxChars, 1024));
  const effectiveMaxChars = Number.isFinite(maxChars) ? maxChars : DEFAULT_AGENT_SWITCH_MAX_CHARS;
  const maxRetainedChars = Math.min(
    1_048_576,
    Math.max(perMessageMaxChars * 16, effectiveMaxChars * 4)
  );
  return {
    maxChars,
    maxSourceMessages,
    toolEvidenceMaxChars,
    perMessageMaxChars,
    toolCaptureCap,
    maxRetainedChars,
    prosePass: {
      includeTerminal: false,
      includeThinking: false,
      terminalTailChars: 0,
    },
  };
}

function extractAgentSwitchRawParts(
  entry: SessionHistoryInput,
  prosePass: GenerationPass,
  rawPaths: Map<string, PathKind>
): { rawProse: string; rawTool: string; rawToolContentOmitted: boolean } | null {
  if (entry.role !== 'user' && entry.role !== 'assistant') return null;
  const proseParts: string[] = [];
  const toolParts: string[] = [];
  let rawToolContentOmitted = false;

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
      if (item.title) rawToolContentOmitted = true;
      for (const block of item.content ?? []) {
        if (block.type === 'diff' && block.path) {
          structuredParts.push(`[Diff: ${block.path}]`);
        } else if (
          block.type === 'terminal_output' ||
          block.type === 'terminal_command' ||
          extractToolBlockText(block) !== null
        ) {
          rawToolContentOmitted = true;
        }
      }
      if (structuredParts.length > 0) toolParts.push(structuredParts.join('\n'));
      continue;
    }

    if (item.type === 'proposed_plan') {
      if (item.status !== 'cleared' && item.markdown?.trim()) {
        proseParts.push(`[Proposed Plan]\n${item.markdown.trim()}`);
      }
      continue;
    }

    const text = extractTextFromItem(item, prosePass);
    if (text && text.trim().length > 0) proseParts.push(text);
  }

  const rawProse = proseParts.join('\n\n');
  const rawTool = toolParts.join('\n\n');
  if (!rawProse && !rawTool) {
    return rawToolContentOmitted
      ? { rawProse: '', rawTool: '', rawToolContentOmitted: true }
      : null;
  }
  return { rawProse, rawTool, rawToolContentOmitted };
}

/** Bounded O(1)-memory replay builder for cross-agent session handovers. */
function createAgentSwitchReplayBuilder(
  options: AgentSwitchReplayOptions,
  seed?: PreSwitchReplaySeed
) {
  const caps = resolveAgentSwitchCaps(
    options.maxChars,
    options.maxSourceMessages,
    options.toolEvidenceMaxChars
  );
  const includeMessagesOmitted = options.includeMessagesOmitted ?? true;

  const rawPaths = seed ? new Map<string, PathKind>(seed.rawPaths) : new Map<string, PathKind>();
  const retentionState: AgentSwitchRetentionState = {
    anchoredFirstUser: seed?.anchoredFirstUser ?? null,
    recentBuffer: seed ? [...seed.recentBuffer] : [],
    retainedChars: seed?.retainedChars ?? 0,
  };
  let totalEligibleMessages = seed?.totalEligibleMessages ?? 0;
  let reachedExcludeBoundary = false;
  let rawToolContentOmitted = seed?.rawToolContentOmitted ?? false;

  return {
    add(entry: SessionHistoryInput): void {
      if (reachedExcludeBoundary) return;
      if (isReplayEntryExcluded(entry, options.excludeTurnId)) {
        reachedExcludeBoundary = true;
        return;
      }
      const built = extractAgentSwitchRawParts(entry, caps.prosePass, rawPaths);
      if (!built) return;
      if (built.rawToolContentOmitted) rawToolContentOmitted = true;
      if (!built.rawProse && !built.rawTool) return;

      totalEligibleMessages += 1;
      const captured: CapturedAgentSwitchEntry = {
        seq: totalEligibleMessages,
        role: entry.role as 'user' | 'assistant',
        proseSlot: built.rawProse
          ? captureRawForCap(built.rawProse, caps.perMessageMaxChars)
          : null,
        toolSlot: built.rawTool ? captureRawForCap(built.rawTool, caps.toolCaptureCap) : null,
      };
      pushCapturedAgentSwitchEntry(retentionState, captured, caps);
    },

    finish(): ReplayPromptResult {
      const paths = new Map<SanitizedCrossProviderText, PathKind>();
      for (const [rawPath, kind] of rawPaths) {
        recordCollectedPath(paths, sanitizeCrossProviderInline(rawPath), kind);
      }

      const { anchoredFirstUser, recentBuffer } = retentionState;
      const firstInBuffer = recentBuffer[0];
      const rawRetained: CapturedAgentSwitchEntry[] =
        anchoredFirstUser && (!firstInBuffer || anchoredFirstUser.seq < firstInBuffer.seq)
          ? [anchoredFirstUser, ...recentBuffer]
          : [...recentBuffer];

      const retained: SanitizedEntry[] = rawRetained.map((entry) => {
        const prose = entry.proseSlot
          ? sanitizeBoundedCrossProviderBody(entry.proseSlot, caps.perMessageMaxChars)
          : { text: EMPTY_SANITIZED_TEXT, wasMiddleTruncated: false };
        const tool = entry.toolSlot
          ? sanitizeBoundedCrossProviderBody(entry.toolSlot, caps.toolCaptureCap)
          : { text: EMPTY_SANITIZED_TEXT, wasMiddleTruncated: false };
        return {
          seq: entry.seq,
          role: entry.role,
          proseText: prose.text,
          toolText: tool.text,
          wasMiddleTruncated: prose.wasMiddleTruncated || tool.wasMiddleTruncated,
        };
      });

      const { budgetedToolByIndex, toolBudgetClipped } = allocateToolEvidenceBudget(
        retained,
        caps.toolEvidenceMaxChars
      );

      const blocks: RenderedBlock[] = [];
      for (let i = 0; i < retained.length; i += 1) {
        const entry = retained[i]!;
        const bodyParts = [entry.proseText, budgetedToolByIndex[i]!].filter(Boolean);
        if (bodyParts.length === 0) continue;
        blocks.push({
          seq: entry.seq,
          role: entry.role,
          blockText: formatLabeledSanitizedBlock(entry.role, bodyParts),
          wasMiddleTruncated: entry.wasMiddleTruncated,
        });
      }

      return assembleAgentSwitchPrompt({
        blocks,
        anchoredFirstSeq: anchoredFirstUser?.seq ?? null,
        totalEligibleMessages,
        rawToolContentOmitted,
        toolBudgetClipped,
        retainedToolsEmpty: budgetedToolByIndex.every((tool) => !tool),
        paths,
        maxChars: caps.maxChars,
        sessionId: options.sessionId,
        includeMessagesOmitted,
      });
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

  const preSwitchCaps = resolveAgentSwitchCaps(options.maxChars);
  let sanitizedBuilder: ReturnType<typeof createAgentSwitchReplayBuilder> | null = null;
  let sawAgentSwitch = false;
  let reachedExclude = false;
  let preSwitchEligibleCount = 0;
  let preSwitchRawToolOmitted = false;
  const preSwitchRetention: AgentSwitchRetentionState = {
    anchoredFirstUser: null,
    recentBuffer: [],
    retainedChars: 0,
  };

  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const terminalTailChars = options.terminalTailChars ?? DEFAULT_TERMINAL_TAIL_CHARS;
  const capacity = Number.isFinite(maxChars) ? Math.max(0, Math.ceil(maxChars)) : Infinity;
  let tailDroppedChars = 0;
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
    if (candidate === candidates[2]) {
      if (capacity === Infinity) {
        candidate.tail += text;
      } else if (capacity === 0) {
        candidate.tail = '';
      } else if (text.length >= capacity) {
        candidate.tail = detachString(text.slice(-capacity));
        tailDroppedChars = 0;
      } else if (candidate.tail.length + text.length > capacity) {
        const dropped = candidate.tail.length + text.length - capacity;
        candidate.tail = (candidate.tail + text).slice(-capacity);
        tailDroppedChars += dropped;
        if (tailDroppedChars >= capacity) {
          candidate.tail = detachString(candidate.tail);
          tailDroppedChars = 0;
        }
      } else {
        candidate.tail += text;
      }
    }
  };
  for (const candidate of candidates) {
    append(candidate, '=== Previous Conversation Context ===\n\n');
  }
  const paths = new Map<string, PathKind>();

  return {
    add(entry: SessionHistoryInput): void {
      if (sawAgentSwitch) {
        sanitizedBuilder!.add(entry);
        return;
      }
      if (isReplayEntryExcluded(entry, options.excludeTurnId)) {
        reachedExclude = true;
        return;
      }
      if (isAgentSwitchedEntry(entry)) {
        if (!reachedExclude) {
          sawAgentSwitch = true;
          sanitizedBuilder = createAgentSwitchReplayBuilder(
            {
              excludeTurnId: options.excludeTurnId,
              ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
              mode: 'agent_switch',
              includeMessagesOmitted: false,
            },
            {
              rawPaths: paths,
              totalEligibleMessages: preSwitchEligibleCount,
              rawToolContentOmitted: preSwitchRawToolOmitted,
              anchoredFirstUser: preSwitchRetention.anchoredFirstUser,
              recentBuffer: preSwitchRetention.recentBuffer,
              retainedChars: preSwitchRetention.retainedChars,
            }
          );
          candidates.length = 0;
          paths.clear();
          preSwitchRetention.recentBuffer.length = 0;
          preSwitchRetention.anchoredFirstUser = null;
          preSwitchRetention.retainedChars = 0;
        }
        return;
      }
      if (entry.role === 'system') return;
      if (entry.role === 'user' || entry.role === 'assistant') {
        const built = extractAgentSwitchRawParts(entry, preSwitchCaps.prosePass, paths);
        if (built) {
          if (built.rawToolContentOmitted) preSwitchRawToolOmitted = true;
          if (built.rawProse || built.rawTool) {
            preSwitchEligibleCount += 1;
            const captured: CapturedAgentSwitchEntry = {
              seq: preSwitchEligibleCount,
              role: entry.role,
              proseSlot: built.rawProse
                ? captureRawForCap(built.rawProse, preSwitchCaps.perMessageMaxChars)
                : null,
              toolSlot: built.rawTool
                ? captureRawForCap(built.rawTool, preSwitchCaps.toolCaptureCap)
                : null,
            };
            pushCapturedAgentSwitchEntry(preSwitchRetention, captured, preSwitchCaps);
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
        return sanitizedBuilder!.finish();
      }
      const { footer } = formatFilesReferencedFooter(paths, {
        order: ['read', 'edit', 'other'],
        maxPaths: Infinity,
        maxFooterChars: Infinity,
      });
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
      return makeReplayPromptResult(text, {
        truncated,
        terminalOmitted,
        terminalTailApplied: !terminalOmitted,
        thinkingOmitted,
        pathsCount: paths.size,
        messagesIncluded: chosen.messages,
      });
    },
  };
}

/** Build a replay prompt from in-memory session history via the streaming builder. */
export function buildReplayPromptFromHistory(
  options: ReplayPromptBuilderOptions & { history: SessionHistoryInput[] }
): ReplayPromptResult {
  const { history, ...builderOptions } = options;
  const builder = createReplayPromptBuilder(builderOptions);
  for (const entry of history) {
    builder.add(entry);
  }
  return builder.finish();
}

/** Check if the last entry before the latest user message is already a resume notice. */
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
