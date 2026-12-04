/**
 * Pure deterministic `HistoryProjector` mapping `AcpEntityStore` transitions into
 * Loro-compatible `MessageContent` items, `HistoryAction` descriptors, and Code Collab
 * diff evidence.
 *
 * Enforces all Lody CRDT durability budgets and cross-client compatibility invariants:
 * - 64 KiB running tool-text deferral (`RUNNING_TOOL_TEXT_HISTORY_BUDGET`), flushed on terminal status
 * - 1 KiB UTF-8 tail budget for terminal output and 1 KiB UTF-8 head budget for terminal commands
 * - 256 KiB head+tail budget for tool text and diff payloads (`truncateToolTextForHistory`)
 * - Stripping inline binary image/audio tool outputs (`stripToolCallContentForHistory`)
 * - Backward-compatible projection of V2 6-state tool statuses (`paused` / `cancelled`),
 *   structured `CanonicalDiff` (`changes` and `git_patch`), `compaction_update`,
 *   Agent-owned terminals, Agent Skills, and child-session `subagent_task` runs
 */

import {
  deriveLocationsFromRawInput,
  deriveLocationsFromToolCallContent,
  stripToolCallContentForHistory,
  truncateToolTextForHistory,
} from '../acp/tool-call-history';
import type {
  DiffBlock,
  MessageContent,
  ModelInfo,
  SubagentRunItem,
  SubagentTaskPayload,
  SubagentTaskStatus,
  TerminalCommandBlock,
  TerminalOutputBlock,
  ToolCallContent,
} from '../ai';
import type { SessionHistoryInput } from '../schema';
import type { HistoryAction } from '../session-data/history-actions';
import type {
  AcpEntityStore,
  EntityStoreStep,
  EntityTransition,
  SessionEntityPartition,
  StoredCompactionEntity,
  StoredMessageEntity,
  StoredSubagentEntity,
  StoredTerminalEntity,
  StoredToolCallEntity,
} from './entity-store';
import type { ProjectedDiffEvidence, SessionActivitySnapshot } from './events';
import {
  isTerminalDomainToolStatus,
  readLodyExtensionMeta,
  type AgentWireSessionId,
  type CanonicalDiff,
  type CanonicalFileChange,
  type DomainAvailableCommand,
  type DomainContentBlock,
  type DomainPlanDocument,
  type DomainToolCallContentBlock,
  type DomainToolCallLocation,
  type DomainToolCallStatus,
} from './types';

/** Durable UTF-8 byte ceiling before running non-terminal tool text updates are deferred. */
export const RUNNING_TOOL_TEXT_HISTORY_BUDGET = 64 * 1024;

/** Durable UTF-8 tail byte ceiling for stored terminal output in Loro CRDT history. */
export const MAX_PROJECTED_TERMINAL_OUTPUT_BYTES = 1024;

/** Durable UTF-8 head byte ceiling for stored terminal command + args in Loro CRDT history. */
export const MAX_PROJECTED_TERMINAL_COMMAND_BYTES = 1024;

const SCHEDULING_TOOL_NAMES = new Set<string>([
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
]);

const utf8Encoder = new TextEncoder();

const utf8Head = (
  value: string,
  maxBytes: number
): { readonly end: number; readonly bytes: number } => {
  let end = 0;
  let bytes = 0;
  while (end < value.length) {
    const unit = value.charCodeAt(end);
    const isPair =
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      end + 1 < value.length &&
      (value.charCodeAt(end + 1) & 0xfc00) === 0xdc00;
    const width = unit < 0x80 ? 1 : unit < 0x800 ? 2 : isPair ? 4 : 3;
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += isPair ? 2 : 1;
  }
  return { end, bytes };
};

const utf8ByteLength = (value: string): number => utf8Head(value, Number.MAX_SAFE_INTEGER).bytes;

/** Keep a valid UTF-8 tail within `MAX_PROJECTED_TERMINAL_OUTPUT_BYTES`. */
export const truncateProjectedTerminalOutput = (
  output: string
): { readonly output: string; readonly truncated: boolean } => {
  if (
    output.length <= MAX_PROJECTED_TERMINAL_OUTPUT_BYTES &&
    utf8Encoder.encode(output).byteLength <= MAX_PROJECTED_TERMINAL_OUTPUT_BYTES
  ) {
    return { output, truncated: false };
  }
  let start = output.length;
  let bytes = 0;
  while (start > 0) {
    const prev = valueCodeAt(output, start - 1);
    const beforePrev = start >= 2 ? valueCodeAt(output, start - 2) : 0;
    const isPair = prev >= 0xdc00 && prev <= 0xdfff && beforePrev >= 0xd800 && beforePrev <= 0xdbff;
    const width = isPair ? 4 : prev < 0x80 ? 1 : prev < 0x800 ? 2 : 3;
    if (bytes + width > MAX_PROJECTED_TERMINAL_OUTPUT_BYTES) break;
    bytes += width;
    start -= isPair ? 2 : 1;
  }
  return { output: output.slice(start), truncated: true };
};

const valueCodeAt = (s: string, index: number): number => s.charCodeAt(index);

/** Keep the head of a terminal command and its args within `MAX_PROJECTED_TERMINAL_COMMAND_BYTES`. */
export const truncateProjectedTerminalCommand = (
  command: string,
  args?: readonly string[] | null,
  cwd?: string | null
): TerminalCommandBlock => {
  const parts = [command, ...(args ?? [])];
  let remaining = MAX_PROJECTED_TERMINAL_COMMAND_BYTES;
  let fits = true;
  for (const part of parts) {
    const head = utf8Head(part, remaining);
    if (head.end < part.length) {
      fits = false;
      break;
    }
    remaining -= head.bytes;
  }
  if (fits) {
    return {
      type: 'terminal_command',
      command,
      ...(args && args.length > 0 ? { args: [...args] } : {}),
      ...(cwd ? { cwd } : {}),
    };
  }

  let budget = MAX_PROJECTED_TERMINAL_COMMAND_BYTES - 3;
  const cmdHead = utf8Head(command, budget);
  if (cmdHead.end < command.length) {
    return {
      type: 'terminal_command',
      command: `${command.slice(0, cmdHead.end)}…`,
      ...(cwd ? { cwd } : {}),
      truncated: true,
    };
  }
  budget -= cmdHead.bytes;
  const truncatedArgs: string[] = [];
  for (const arg of args ?? []) {
    const argHead = utf8Head(arg, budget);
    if (argHead.end < arg.length) {
      truncatedArgs.push(`${arg.slice(0, argHead.end)}…`);
      break;
    }
    truncatedArgs.push(arg);
    budget -= argHead.bytes;
  }
  return {
    type: 'terminal_command',
    command,
    ...(truncatedArgs.length > 0 ? { args: truncatedArgs } : {}),
    ...(cwd ? { cwd } : {}),
    truncated: true,
  };
};

type ToolCallHistoryMessage = Extract<MessageContent, { type: 'tool_call' }>;

/** Map 6-state V2 `DomainToolCallStatus` onto durable 4-state `ToolCallMessageSchema` status. */
export const mapDomainToolStatusToDurable = (
  status: DomainToolCallStatus
): ToolCallHistoryMessage['status'] => {
  switch (status) {
    case 'pending':
      return 'pending';
    case 'in_progress':
    case 'paused':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'cancelled':
      return 'failed';
  }
};

const convertSingleFileChangeToDiffBlock = (
  change: CanonicalFileChange
): DiffBlock & Record<string, unknown> => {
  switch (change.type) {
    case 'create':
      return {
        type: 'diff',
        path: change.path,
        oldText: null,
        newText: truncateToolTextForHistory(change.newText),
      };
    case 'modify':
      return {
        type: 'diff',
        path: change.path,
        oldText: truncateToolTextForHistory(change.oldText),
        newText: truncateToolTextForHistory(change.newText),
      };
    case 'delete':
      return {
        type: 'diff',
        path: change.path,
        oldText: change.oldText != null ? truncateToolTextForHistory(change.oldText) : '',
        newText: '',
      };
    case 'rename':
      return {
        type: 'diff',
        path: change.newPath,
        oldPath: change.oldPath,
        oldText: change.oldText != null ? truncateToolTextForHistory(change.oldText) : '',
        newText: change.newText != null ? truncateToolTextForHistory(change.newText) : '',
      };
    case 'binary':
      return {
        type: 'diff',
        path: change.path,
        oldText: null,
        newText: '',
        binary: true,
        ...(change.action ? { changeAction: change.action } : {}),
      };
  }
};

/**
 * Parse unified `git_patch` text into backward-compatible per-file `DiffBlock` entries
 * so existing Lody diff cards and `deriveLocationsFromToolCallContent` render V2 patches
 * seamlessly without requiring client upgrades.
 */
export const parseGitPatchIntoDiffBlocks = (
  patchText: string
): readonly (DiffBlock & Record<string, unknown>)[] => {
  const lines = patchText.split('\n');
  const results: Array<DiffBlock & Record<string, unknown>> = [];

  let currentPath: string | null = null;
  let isNewFile = false;
  let oldLines: string[] = [];
  let newLines: string[] = [];
  let inHunk = false;

  const flushCurrent = () => {
    if (!currentPath) return;
    results.push({
      type: 'diff',
      path: currentPath,
      oldText: isNewFile ? null : truncateToolTextForHistory(oldLines.join('\n')),
      newText: truncateToolTextForHistory(newLines.join('\n')),
      diffFormat: 'git_patch',
    });
    currentPath = null;
    isNewFile = false;
    oldLines = [];
    newLines = [];
    inHunk = false;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushCurrent();
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (match?.[2]) {
        currentPath = match[2];
      }
      continue;
    }
    if (!inHunk && line.startsWith('new file mode')) {
      isNewFile = true;
      continue;
    }
    if (!inHunk && line.startsWith('--- ')) {
      const fromHeader = line.slice(4).trim();
      if (fromHeader === '/dev/null') {
        isNewFile = true;
      } else if (!currentPath) {
        currentPath = fromHeader.replace(/^a\//, '');
      }
      continue;
    }
    if (!inHunk && line.startsWith('+++ ')) {
      const toHeader = line.slice(4).trim();
      if (toHeader !== '/dev/null') {
        currentPath = toHeader.replace(/^b\//, '');
      }
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (inHunk) {
      if (line.startsWith('\\ No newline at end of file')) continue;
      if (line.startsWith('+')) {
        newLines.push(line.slice(1));
      } else if (line.startsWith('-')) {
        oldLines.push(line.slice(1));
      } else if (line.startsWith(' ')) {
        const ctx = line.slice(1);
        oldLines.push(ctx);
        newLines.push(ctx);
      }
    }
  }
  flushCurrent();

  if (results.length === 0 && patchText.trim().length > 0) {
    return [
      {
        type: 'diff',
        path: 'patch',
        oldText: null,
        newText: truncateToolTextForHistory(patchText),
        diffFormat: 'git_patch',
      },
    ];
  }
  return results;
};

/** Project a `CanonicalDiff` into durable `DiffBlock` items. */
export const projectCanonicalDiffToBlocks = (
  diff: CanonicalDiff
): readonly (DiffBlock & Record<string, unknown>)[] => {
  if (diff.kind === 'changes') {
    return diff.changes.map(convertSingleFileChangeToDiffBlock);
  }
  return parseGitPatchIntoDiffBlocks(diff.patch);
};

const projectDomainContentBlockToStandard = (
  block: DomainContentBlock
): Extract<ToolCallContent, { type: 'content' }>['content'] | null => {
  switch (block.type) {
    case 'text':
      return {
        type: 'text',
        text: block.text,
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'image':
      return {
        type: 'image',
        data: block.data,
        mimeType: block.mimeType,
        ...(block.uri !== undefined ? { uri: block.uri } : {}),
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'audio':
      return {
        type: 'audio',
        data: block.data,
        mimeType: block.mimeType,
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'resource_link':
      return {
        type: 'resource_link',
        name: block.name,
        uri: block.uri,
        ...(block.title !== undefined ? { title: block.title } : {}),
        ...(block.description !== undefined ? { description: block.description } : {}),
        ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
        ...(block.size !== undefined ? { size: block.size } : {}),
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'resource':
      return {
        type: 'resource',
        resource:
          block.resource.kind === 'text'
            ? {
                uri: block.resource.uri,
                text: block.resource.text,
                ...(block.resource.mimeType !== undefined
                  ? { mimeType: block.resource.mimeType }
                  : {}),
                ...(block.resource.meta ? { _meta: block.resource.meta } : {}),
              }
            : {
                uri: block.resource.uri,
                blob: block.resource.blobBase64,
                ...(block.resource.mimeType !== undefined
                  ? { mimeType: block.resource.mimeType }
                  : {}),
                ...(block.resource.meta ? { _meta: block.resource.meta } : {}),
              },
        ...(block.meta ? { _meta: block.meta } : {}),
      };
    case 'skill':
      return {
        type: 'text',
        text: block.argumentsText ? `/${block.name} ${block.argumentsText}` : `/${block.name}`,
        _meta: {
          ...(block.meta ?? {}),
          'ai.lody/skill': { name: block.name },
        },
      };
  }
};

const measureToolTextBytes = (blocks: readonly ToolCallContent[]): number => {
  let total = 0;
  for (const block of blocks) {
    if (block.type === 'content' && block.content.type === 'text') {
      total += utf8ByteLength(block.content.text);
    }
  }
  return total;
};

const isTextToolBlock = (block: ToolCallContent): boolean =>
  block.type === 'content' && block.content.type === 'text';

const asPlainRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const boundSchedulingPayload = (value: unknown): Record<string, unknown> | undefined => {
  const rec = asPlainRecord(value);
  if (!rec) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = typeof v === 'string' ? truncateToolTextForHistory(v) : v;
  }
  return out;
};

/** Ordered entity slot inside a session's projected item list. */
export interface ProjectedSlotKey {
  readonly kind:
    | 'message'
    | 'tool_call'
    | 'standalone_terminal'
    | 'compaction'
    | 'plan'
    | 'subagent'
    | 'commands';
  readonly id: string;
}

/** Per-tool running text budget tracking state. */
export interface RunningToolTextBudgetRecord {
  readonly writtenBytes: number;
  readonly retainedTextBlocks: readonly ToolCallContent[];
  readonly isDeferring: boolean;
}

/** Immutable state owned by `HistoryProjector` across streaming steps. */
export interface HistoryProjectorState {
  readonly slotsBySession: ReadonlyMap<AgentWireSessionId, readonly ProjectedSlotKey[]>;
  readonly itemMapBySession: ReadonlyMap<
    AgentWireSessionId,
    ReadonlyMap<string, readonly MessageContent[]>
  >;
  readonly toolTextBudgets: ReadonlyMap<string, RunningToolTextBudgetRecord>;
  readonly emittedDiffHashes: ReadonlySet<string>;
}

/** Create an initial empty `HistoryProjectorState`. */
export const createHistoryProjectorState = (): HistoryProjectorState => ({
  slotsBySession: new Map(),
  itemMapBySession: new Map(),
  toolTextBudgets: new Map(),
  emittedDiffHashes: new Map<string, true>().keys() ? new Set() : new Set(),
});

/** Options controlling projection timestamps and target turn identity. */
export interface HistoryProjectionOptions {
  readonly targetTurnId?: string;
  readonly nowMs?: number;
  readonly machineTimeZone?: string;
}

/** Output of `projectEntityStepToHistory`. */
export interface HistoryProjectionResult {
  readonly state: HistoryProjectorState;
  readonly rootItemsChanged: boolean;
  readonly rootItems: readonly MessageContent[];
  readonly diffEvidences: readonly ProjectedDiffEvidence[];
  readonly acknowledgedEchoMessageIds: readonly string[];
  readonly activityChanged?: {
    readonly previous: SessionActivitySnapshot;
    readonly current: SessionActivitySnapshot;
  };
}

const makeSlotMapKey = (slot: ProjectedSlotKey): string => `${slot.kind}:${slot.id}`;
const makeToolBudgetKey = (sessionId: AgentWireSessionId, toolCallId: string): string =>
  `${sessionId}\x00${toolCallId}`;

const ensureSlot = (
  slots: readonly ProjectedSlotKey[],
  slot: ProjectedSlotKey
): readonly ProjectedSlotKey[] => {
  if (slots.some((s) => s.kind === slot.kind && s.id === slot.id)) {
    return slots;
  }
  return [...slots, slot];
};

const projectMessageEntity = (entity: StoredMessageEntity): readonly MessageContent[] => {
  if (entity.role === 'user') {
    return [];
  }
  if (entity.role === 'thought') {
    const combined = entity.blocks
      .filter((b): b is Extract<DomainContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('');
    return combined.length > 0 ? [{ type: 'thought', text: combined }] : [];
  }

  const out: MessageContent[] = [];
  for (const block of entity.blocks) {
    if (block.type === 'text') {
      if (block.text.length === 0) continue;
      const prefix =
        entity.role === 'session_message' && entity.senderSessionId
          ? `[Session ${entity.senderSessionId}] `
          : '';
      out.push({
        type: 'text',
        text: prefix + block.text,
        ...(entity.phase
          ? { messagePhase: entity.phase }
          : entity.role === 'session_message'
            ? { messagePhase: 'commentary' as const }
            : {}),
      });
    } else if (block.type === 'resource_link') {
      out.push({
        type: 'text',
        text: `[${block.title ?? block.name}](${block.uri})`,
        ...(entity.phase ? { messagePhase: entity.phase } : {}),
      });
    }
  }
  return out;
};

const projectTerminalBlocks = (
  terminals: readonly StoredTerminalEntity[]
): readonly (TerminalCommandBlock | TerminalOutputBlock)[] => {
  const blocks: Array<TerminalCommandBlock | TerminalOutputBlock> = [];
  let combinedOutput = '';
  let anyTruncated = false;
  let lastExitStatus: StoredTerminalEntity['exitStatus'] = null;
  let lastTerminalId: string | undefined;

  for (const term of terminals) {
    if (term.command !== null) {
      blocks.push(truncateProjectedTerminalCommand(term.command, term.args, term.cwd));
    }
    if (term.output.length > 0 || term.exitStatus !== null) {
      const tail = truncateProjectedTerminalOutput(term.output);
      anyTruncated ||= tail.truncated || term.truncated;
      combinedOutput = combinedOutput ? `${combinedOutput}\n${tail.output}` : tail.output;
      if (term.exitStatus !== null) {
        lastExitStatus = term.exitStatus;
      }
      lastTerminalId = term.terminalId;
    }
  }

  if (combinedOutput.length > 0 || lastExitStatus !== null) {
    const finalTail = truncateProjectedTerminalOutput(combinedOutput);
    blocks.push({
      type: 'terminal_output',
      output: finalTail.output,
      stream: 'combined',
      ...(lastTerminalId ? { terminalId: lastTerminalId } : {}),
      truncated: anyTruncated || finalTail.truncated,
      ...(lastExitStatus ? { exitStatus: lastExitStatus } : {}),
    });
  }

  return blocks;
};

const projectToolCallEntity = (
  sessionId: AgentWireSessionId,
  entity: StoredToolCallEntity,
  linkedTerminals: readonly StoredTerminalEntity[],
  budgets: Map<string, RunningToolTextBudgetRecord>,
  emittedDiffHashes: Set<string>,
  diffOut: ProjectedDiffEvidence[],
  options?: HistoryProjectionOptions
): ToolCallHistoryMessage => {
  const rawBlocks: ToolCallContent[] = [];
  let hasExplicitDiffInCurrentContent = false;

  for (const block of entity.content) {
    if (block.type === 'content') {
      const std = projectDomainContentBlockToStandard(block.content);
      if (std) {
        rawBlocks.push({
          type: 'content',
          content: std,
          ...(block.meta ? { _meta: block.meta } : {}),
        });
      }
    } else if (block.type === 'diff') {
      hasExplicitDiffInCurrentContent = true;
      for (const diffBlock of projectCanonicalDiffToBlocks(block.diff)) {
        rawBlocks.push(diffBlock);
      }
      const sig = JSON.stringify([sessionId, entity.toolCallId, block.diff]);
      if (!emittedDiffHashes.has(sig)) {
        emittedDiffHashes.add(sig);
        diffOut.push({ sessionId, toolCallId: entity.toolCallId, diff: block.diff });
      }
    }
  }

  if (!hasExplicitDiffInCurrentContent && entity.accumulatedDiffs.length > 0) {
    for (const accDiff of entity.accumulatedDiffs) {
      for (const diffBlock of projectCanonicalDiffToBlocks(accDiff)) {
        rawBlocks.push(diffBlock);
      }
    }
  }

  if (rawBlocks.length === 0 && entity.streamedTextBuffer.length > 0) {
    rawBlocks.push({
      type: 'content',
      content: {
        type: 'text',
        text: entity.streamedTextBuffer,
      },
    });
  }

  for (const termBlock of projectTerminalBlocks(linkedTerminals)) {
    rawBlocks.push(termBlock);
  }

  const sanitizedBlocks = stripToolCallContentForHistory(entity.toolKind ?? null, rawBlocks);
  const budgetKey = makeToolBudgetKey(sessionId, entity.toolCallId);
  const terminal = isTerminalDomainToolStatus(entity.status);
  let finalBlocks: ToolCallContent[] = sanitizedBlocks;

  if (terminal) {
    budgets.delete(budgetKey);
  } else {
    const currentTextBlocks = sanitizedBlocks.filter(isTextToolBlock);
    const incomingBytes = measureToolTextBytes(currentTextBlocks);
    const prevBudget = budgets.get(budgetKey);
    if (prevBudget?.isDeferring) {
      const nonText = sanitizedBlocks.filter((b) => !isTextToolBlock(b));
      finalBlocks = [...prevBudget.retainedTextBlocks, ...nonText];
    } else {
      const nextWritten = (prevBudget?.writtenBytes ?? 0) + incomingBytes;
      const shouldStartDeferring = nextWritten > RUNNING_TOOL_TEXT_HISTORY_BUDGET;
      budgets.set(budgetKey, {
        writtenBytes: nextWritten,
        retainedTextBlocks: currentTextBlocks,
        isDeferring: shouldStartDeferring,
      });
    }
  }

  const explicitLocations: ToolCallHistoryMessage['locations'] =
    entity.locations.length > 0
      ? entity.locations.map((loc: DomainToolCallLocation) => ({
          path: loc.path,
          ...(loc.line !== undefined ? { line: loc.line } : {}),
          ...(loc.startLine !== undefined ? { startLine: loc.startLine } : {}),
          ...(loc.endLine !== undefined ? { endLine: loc.endLine } : {}),
          ...(loc.startColumn !== undefined ? { startColumn: loc.startColumn } : {}),
          ...(loc.endColumn !== undefined ? { endColumn: loc.endColumn } : {}),
          ...(loc.meta ? { _meta: loc.meta } : {}),
        }))
      : undefined;

  const locations =
    explicitLocations ??
    deriveLocationsFromToolCallContent(rawBlocks) ??
    deriveLocationsFromRawInput(entity.rawInput);

  const canonicalToolNameRaw = readLodyExtensionMeta(entity.meta, 'tool_name', 'toolName');
  const toolName =
    typeof canonicalToolNameRaw === 'string' && canonicalToolNameRaw.length > 0
      ? canonicalToolNameRaw
      : undefined;
  const isSchedulingTool = toolName !== undefined && SCHEDULING_TOOL_NAMES.has(toolName);

  const activityMeta = asPlainRecord(readLodyExtensionMeta(entity.meta, 'activity', 'activity'));
  const activityKind: ToolCallHistoryMessage['activityKind'] =
    activityMeta?.kind === 'context_compaction'
      ? 'context_compaction'
      : activityMeta?.kind === 'retry'
        ? 'codex_retry'
        : undefined;

  let projectedMeta: Record<string, unknown> | undefined = entity.meta
    ? { ...entity.meta }
    : undefined;
  if (entity.status === 'paused' || entity.status === 'cancelled') {
    projectedMeta = {
      ...(projectedMeta ?? {}),
      'ai.lody/tool_status': entity.status,
    };
  }
  if (entity.cancellable && !terminal) {
    projectedMeta = {
      ...(projectedMeta ?? {}),
      'ai.lody/cancellable': true,
    };
  }

  return {
    type: 'tool_call',
    toolCallId: entity.toolCallId,
    title: entity.effectiveTitle,
    status: mapDomainToolStatusToDurable(entity.status),
    ...(entity.toolKind ? { kind: entity.toolKind } : {}),
    ...(finalBlocks.length > 0 ? { content: finalBlocks } : {}),
    ...(locations && locations.length > 0 ? { locations } : {}),
    ...(projectedMeta ? { _meta: projectedMeta } : {}),
    ...(activityKind ? { activityKind } : {}),
    ...(toolName ? { toolName } : {}),
    ...(isSchedulingTool
      ? {
          rawInput: boundSchedulingPayload(entity.rawInput),
          rawOutput: boundSchedulingPayload(entity.rawOutput),
          ...(options?.machineTimeZone ? { schedulingTimeZone: options.machineTimeZone } : {}),
          ...(options?.nowMs !== undefined ? { recordedAtMs: options.nowMs } : {}),
        }
      : {}),
  };
};

const projectStandaloneTerminalEntity = (entity: StoredTerminalEntity): ToolCallHistoryMessage => {
  const content = [...projectTerminalBlocks([entity])];
  const status: ToolCallHistoryMessage['status'] =
    entity.status === 'running'
      ? 'in_progress'
      : entity.status === 'completed'
        ? 'completed'
        : 'failed';
  return {
    type: 'tool_call',
    toolCallId: `acp-terminal:${entity.terminalId}`,
    title: entity.command ?? 'Terminal',
    status,
    kind: 'execute',
    ...(content.length > 0 ? { content } : {}),
    ...(entity.status === 'cancelled' || entity.cancellable
      ? {
          _meta: {
            ...(entity.meta ?? {}),
            ...(entity.status === 'cancelled' ? { 'ai.lody/tool_status': 'cancelled' } : {}),
            ...(entity.cancellable && entity.status === 'running'
              ? { 'ai.lody/cancellable': true }
              : {}),
          },
        }
      : entity.meta
        ? { _meta: entity.meta }
        : {}),
  };
};

const projectCompactionEntity = (entity: StoredCompactionEntity): ToolCallHistoryMessage => {
  const content: ToolCallContent[] = [];
  for (const block of entity.summaryBlocks) {
    const std = projectDomainContentBlockToStandard(block);
    if (std) {
      content.push({
        type: 'content',
        content: std.type === 'text' ? { ...std, text: truncateToolTextForHistory(std.text) } : std,
      });
    }
  }
  const status: ToolCallHistoryMessage['status'] =
    entity.status === 'in_progress'
      ? 'in_progress'
      : entity.status === 'completed'
        ? 'completed'
        : 'failed';

  return {
    type: 'tool_call',
    toolCallId: `acp-compaction:${entity.compactionId}`,
    title: 'Context compaction',
    status,
    kind: 'think',
    activityKind: 'context_compaction',
    ...(content.length > 0 ? { content } : {}),
    _meta: {
      ...(entity.meta ?? {}),
      lody: {
        ...(asPlainRecord(entity.meta?.lody) ?? {}),
        activity: { kind: 'context_compaction' },
      },
      'ai.lody/compaction': {
        status: entity.status,
        ...(entity.trigger ? { trigger: entity.trigger } : {}),
        ...(entity.preTokens !== null ? { preTokens: entity.preTokens } : {}),
      },
    },
  };
};

const projectPlanDocument = (
  planId: string,
  plan: DomainPlanDocument | null,
  targetTurnId: string
): readonly MessageContent[] => {
  if (plan === null) {
    return [
      {
        type: 'proposed_plan',
        turnId: targetTurnId,
        markdown: '',
        status: 'cleared',
        isLatest: true,
      },
    ];
  }
  if (plan.type === 'items') {
    return [
      {
        type: 'plan',
        entries: plan.entries.map((entry) => ({
          ...(entry.id ? { id: entry.id } : {}),
          content: entry.content,
          priority: entry.priority,
          status: entry.status === 'cancelled' ? 'completed' : entry.status,
          ...(entry.meta ? { _meta: entry.meta } : {}),
        })),
      },
    ];
  }
  if (plan.type === 'markdown') {
    return [
      {
        type: 'proposed_plan',
        turnId: targetTurnId,
        markdown: truncateToolTextForHistory(plan.content),
        status: plan.status ?? 'completed',
        isLatest: true,
      },
    ];
  }
  return [
    {
      type: 'proposed_plan',
      turnId: targetTurnId,
      markdown: `[Plan (${planId})](${plan.uri})`,
      status: 'completed',
      isLatest: true,
    },
  ];
};

const projectCommandsList = (commands: readonly DomainAvailableCommand[]): MessageContent => ({
  type: 'available_commands',
  commands: commands.map((cmd) => ({
    name: cmd.name,
    description: cmd.description,
    ...(cmd.inputHint ? { input: { hint: cmd.inputHint } } : {}),
    _meta:
      cmd.kind === 'skill'
        ? {
            ...(cmd.meta ?? {}),
            'ai.lody/command_kind': 'skill',
            ...(cmd.path ? { 'ai.lody/skill_path': cmd.path } : {}),
          }
        : (cmd.meta ?? undefined),
  })),
});

const assembleSessionItems = (
  slots: readonly ProjectedSlotKey[],
  itemMap: ReadonlyMap<string, readonly MessageContent[]>
): readonly MessageContent[] => {
  const flat: MessageContent[] = [];
  for (const slot of slots) {
    const items = itemMap.get(makeSlotMapKey(slot));
    if (!items) continue;
    for (const item of items) {
      flat.push(item);
    }
  }
  return flat;
};

const projectSubagentEntity = (
  entity: StoredSubagentEntity,
  childItems: readonly MessageContent[]
): Extract<MessageContent, { type: 'subagent_task' }> => {
  const durableStatus: SubagentTaskStatus =
    entity.status === 'pending'
      ? 'pending'
      : entity.status === 'in_progress'
        ? 'in_progress'
        : entity.status === 'completed'
          ? 'completed'
          : 'failed';

  const snapshotState = entity.status === 'in_progress' ? ('running' as const) : entity.status;

  const runItems: SubagentRunItem[] = childItems.filter(
    (item): item is SubagentRunItem =>
      item.type === 'text' ||
      item.type === 'thought' ||
      item.type === 'tool_call' ||
      item.type === 'plan'
  );

  const payload: SubagentTaskPayload = {
    taskId: entity.subagentId,
    status: durableStatus,
    taskKind: 'subagent',
    ...((entity.name ?? entity.role) ? { actor: entity.name ?? entity.role ?? undefined } : {}),
    ...(entity.role ? { subagentType: entity.role } : {}),
    ...(entity.description ? { description: entity.description } : {}),
    ...(entity.toolCallId ? { toolUseId: entity.toolCallId } : {}),
    ...(entity.modelId ? { modelId: entity.modelId } : {}),
    ...(entity.summary ? { summary: entity.summary } : {}),
    ...(entity.error ? { error: entity.error } : {}),
    ...(entity.status === 'cancelled' ? { rawStatus: 'cancelled' } : {}),
    run: {
      sessionId: entity.childSessionId,
      snapshot: {
        state: snapshotState,
        ...(entity.toolCallId ? { parentToolCallId: entity.toolCallId } : {}),
        ...(entity.name ? { name: entity.name } : {}),
        ...(entity.description ? { description: entity.description } : {}),
        ...(entity.modelId ? { modelId: entity.modelId } : {}),
        ...(entity.summary ? { summary: entity.summary } : {}),
        ...(entity.status === 'cancelled'
          ? { reason: { code: 'cancelled', ...(entity.error ? { message: entity.error } : {}) } }
          : entity.status === 'failed' && entity.error
            ? { reason: { code: 'error', message: entity.error } }
            : {}),
        support: {
          stream: ['text', 'thought', 'tool', 'plan'],
          progress: false,
          outputRead: 'live_tail',
          cancel: entity.cancellable,
        },
      },
      items: runItems,
    },
  };

  return {
    type: 'subagent_task',
    ...payload,
  };
};

/**
 * Pure projection step: transforms an `EntityStoreStep` into updated session `MessageContent[]`
 * items, Code Collab diff evidence, and echo deduplication acknowledgements.
 */
export const projectEntityStepToHistory = (
  projectorState: HistoryProjectorState,
  step: EntityStoreStep,
  options?: HistoryProjectionOptions
): HistoryProjectionResult => {
  if (step.transitions.length === 0) {
    const rootId = step.store.rootSessionId;
    const rootSlots = rootId ? (projectorState.slotsBySession.get(rootId) ?? []) : [];
    const rootMap = rootId ? (projectorState.itemMapBySession.get(rootId) ?? new Map()) : new Map();
    return {
      state: projectorState,
      rootItemsChanged: false,
      rootItems: assembleSessionItems(rootSlots, rootMap),
      diffEvidences: [],
      acknowledgedEchoMessageIds: [],
    };
  }

  const nextSlotsBySession = new Map(projectorState.slotsBySession);
  const nextItemMapBySession = new Map<
    AgentWireSessionId,
    Map<string, readonly MessageContent[]>
  >();
  for (const [sid, map] of projectorState.itemMapBySession.entries()) {
    nextItemMapBySession.set(sid, new Map(map));
  }
  const nextBudgets = new Map(projectorState.toolTextBudgets);
  const nextDiffHashes = new Set(projectorState.emittedDiffHashes);

  const diffEvidences: ProjectedDiffEvidence[] = [];
  const acknowledgedEchoMessageIds: string[] = [];
  const touchedSessions = new Set<AgentWireSessionId>();
  let activityChanged: HistoryProjectionResult['activityChanged'];

  const setSlotItems = (
    sessionId: AgentWireSessionId,
    slot: ProjectedSlotKey,
    items: readonly MessageContent[]
  ) => {
    const curSlots = nextSlotsBySession.get(sessionId) ?? [];
    nextSlotsBySession.set(sessionId, ensureSlot(curSlots, slot));
    let sessionMap = nextItemMapBySession.get(sessionId);
    if (!sessionMap) {
      sessionMap = new Map();
      nextItemMapBySession.set(sessionId, sessionMap);
    }
    sessionMap.set(makeSlotMapKey(slot), items);
    touchedSessions.add(sessionId);
  };

  const targetTurnId = options?.targetTurnId ?? 'turn-active';

  for (const transition of step.transitions) {
    const sid = transition.scope.sessionId;
    switch (transition.kind) {
      case 'activity_updated': {
        if (transition.scope.parentSessionId === null) {
          activityChanged = {
            previous: transition.previous,
            current: transition.current,
          };
        }
        break;
      }

      case 'message_changed': {
        if (transition.entity.role === 'user' && transition.entity.isAcknowledgedLocalEcho) {
          acknowledgedEchoMessageIds.push(transition.entity.messageId);
          break;
        }
        if (transition.isResetOnly) {
          break;
        }
        const projected = projectMessageEntity(transition.entity);
        if (projected.length > 0) {
          setSlotItems(sid, { kind: 'message', id: transition.entity.messageId }, projected);
        }
        break;
      }

      case 'tool_call_changed': {
        const projected = projectToolCallEntity(
          sid,
          transition.entity,
          transition.linkedTerminals,
          nextBudgets,
          nextDiffHashes,
          diffEvidences,
          options
        );
        setSlotItems(sid, { kind: 'tool_call', id: transition.entity.toolCallId }, [projected]);
        break;
      }

      case 'standalone_terminal_changed': {
        const projected = projectStandaloneTerminalEntity(transition.entity);
        setSlotItems(sid, { kind: 'standalone_terminal', id: transition.entity.terminalId }, [
          projected,
        ]);
        break;
      }

      case 'compaction_changed': {
        if (transition.isResetOnly) break;
        const projected = projectCompactionEntity(transition.entity);
        setSlotItems(sid, { kind: 'compaction', id: transition.entity.compactionId }, [projected]);
        break;
      }

      case 'plan_changed': {
        const projected = projectPlanDocument(transition.planId, transition.plan, targetTurnId);
        setSlotItems(sid, { kind: 'plan', id: transition.planId }, projected);
        break;
      }

      case 'subagent_changed': {
        const childSlots = nextSlotsBySession.get(transition.entity.childSessionId) ?? [];
        const childMap = nextItemMapBySession.get(transition.entity.childSessionId) ?? new Map();
        const childItems = assembleSessionItems(childSlots, childMap);
        const projected = projectSubagentEntity(transition.entity, childItems);
        setSlotItems(sid, { kind: 'subagent', id: transition.entity.subagentId }, [projected]);
        break;
      }

      case 'commands_changed': {
        if (transition.scope.parentSessionId === null) {
          setSlotItems(sid, { kind: 'commands', id: 'available_commands' }, [
            projectCommandsList(transition.commands),
          ]);
        }
        break;
      }

      case 'config_options_changed':
      case 'session_info_changed':
      case 'usage_changed':
      case 'notice_emitted':
      case 'replay_completed':
        break;
    }
  }

  const propagateChildToParent = (childSessionId: AgentWireSessionId) => {
    const childPartition: SessionEntityPartition | undefined =
      step.store.partitions.get(childSessionId);
    const parentId = childPartition?.scope.parentSessionId;
    if (!parentId) return;
    const parentPartition = step.store.partitions.get(parentId);
    if (!parentPartition) return;
    const subagentId = parentPartition.childSessionToSubagentId.get(childSessionId);
    if (!subagentId) return;
    const subagentEntity = parentPartition.subagents.get(subagentId);
    if (!subagentEntity) return;

    const childSlots = nextSlotsBySession.get(childSessionId) ?? [];
    const childMap = nextItemMapBySession.get(childSessionId) ?? new Map();
    const childItems = assembleSessionItems(childSlots, childMap);
    const updatedSubagentItem = projectSubagentEntity(subagentEntity, childItems);
    setSlotItems(parentId, { kind: 'subagent', id: subagentId }, [updatedSubagentItem]);
    propagateChildToParent(parentId);
  };

  for (const sid of [...touchedSessions]) {
    const part = step.store.partitions.get(sid);
    if (part?.scope.parentSessionId) {
      propagateChildToParent(sid);
    }
  }

  const rootId = step.store.rootSessionId;
  const rootSlots = rootId ? (nextSlotsBySession.get(rootId) ?? []) : [];
  const rootMap = rootId ? (nextItemMapBySession.get(rootId) ?? new Map()) : new Map();
  const rootItems = assembleSessionItems(rootSlots, rootMap);
  const rootItemsChanged = rootId !== null && touchedSessions.has(rootId);

  return {
    state: {
      slotsBySession: nextSlotsBySession,
      itemMapBySession: nextItemMapBySession,
      toolTextBudgets: nextBudgets,
      emittedDiffHashes: nextDiffHashes,
    },
    rootItemsChanged,
    rootItems,
    diffEvidences,
    acknowledgedEchoMessageIds,
    ...(activityChanged ? { activityChanged } : {}),
  };
};

/**
 * Build Loro `HistoryAction` mutations from a `HistoryProjectionResult` for a target
 * assistant `turnId`.
 */
export const buildHistoryActionsFromProjection = (
  projection: HistoryProjectionResult,
  targetTurnId: string,
  endedAtMs?: number
): readonly HistoryAction[] => {
  const actions: HistoryAction[] = [];
  if (projection.rootItemsChanged) {
    actions.push({
      kind: 'assistant-items',
      turnId: targetTurnId,
      mode: 'replace',
      items: [...projection.rootItems],
    });
  }
  if (
    projection.activityChanged?.current.state === 'idle' &&
    projection.activityChanged.previous.state !== 'idle' &&
    endedAtMs !== undefined
  ) {
    if (projection.activityChanged.current.usage) {
      const u = projection.activityChanged.current.usage;
      if ((u.inputTokens ?? 0) > 0 || (u.outputTokens ?? 0) > 0 || (u.totalTokens ?? 0) > 0) {
        actions.push({
          kind: 'assistant-token-usage',
          turnId: targetTurnId,
          add: {
            inputTokens: u.inputTokens ?? 0,
            outputTokens: u.outputTokens ?? 0,
            cacheReadInputTokens: u.cachedReadTokens ?? 0,
            cacheCreationInputTokens: u.cachedWriteTokens ?? 0,
            reasoningOutputTokens: u.thoughtTokens ?? 0,
            ...(u.cost === null
              ? { costUSD: null }
              : u.cost?.currency === 'USD'
                ? { costUSD: u.cost.amount }
                : {}),
          },
        });
      }
    }
    actions.push({
      kind: 'finish-assistant',
      turnId: targetTurnId,
      endedAt: endedAtMs,
    });
  }
  return actions;
};

/**
 * Convenience pure helper that applies a projected assistant item list onto a
 * `SessionHistoryInput[]` snapshot (creating or replacing the open assistant turn).
 */
export const applyProjectionToSessionHistory = (
  history: readonly SessionHistoryInput[],
  projection: HistoryProjectionResult,
  options?: {
    readonly assistantTurnId?: string;
    readonly timestampIso?: string;
    readonly modelInfo?: ModelInfo;
    readonly endedAtMs?: number;
  }
): SessionHistoryInput[] => {
  if (!projection.rootItemsChanged && !projection.activityChanged) {
    return [...history];
  }

  const next = [...history];
  const turnId = options?.assistantTurnId ?? 'assistant-turn-1';
  const existingIdx = next.findIndex((entry) => entry.id === turnId && entry.role === 'assistant');

  const isFinishing =
    projection.activityChanged?.current.state === 'idle' &&
    projection.activityChanged.previous.state !== 'idle';

  if (existingIdx >= 0) {
    const current = next[existingIdx]!;
    next[existingIdx] = {
      ...current,
      ...(projection.rootItemsChanged ? { items: [...projection.rootItems] } : {}),
      ...(options?.modelInfo ? { modelInfo: options.modelInfo } : {}),
      ...(isFinishing
        ? {
            finished: true,
            ...(options?.endedAtMs !== undefined ? { endedAt: options.endedAtMs } : {}),
          }
        : {}),
    };
    return next;
  }

  if (projection.rootItems.length === 0) {
    return next;
  }

  next.push({
    id: turnId,
    role: 'assistant',
    timestamp: options?.timestampIso ?? new Date(0).toISOString(),
    items: [...projection.rootItems],
    fileDiff: [],
    ...(options?.modelInfo ? { modelInfo: options.modelInfo } : {}),
    ...(isFinishing
      ? {
          finished: true,
          ...(options?.endedAtMs !== undefined ? { endedAt: options.endedAtMs } : {}),
        }
      : {}),
  });
  return next;
};

/** Convenience pipeline running `applyDomainEvent` + `projectEntityStepToHistory` over a batch. */
export const reduceDomainEventBatch = (
  initialStore: AcpEntityStore,
  initialProjector: HistoryProjectorState,
  events: readonly import('./events').AgentDomainEvent[],
  options?: HistoryProjectionOptions
): {
  readonly store: AcpEntityStore;
  readonly projector: HistoryProjectorState;
  readonly rootItems: readonly MessageContent[];
  readonly rootItemsChanged: boolean;
  readonly diffEvidences: readonly ProjectedDiffEvidence[];
  readonly acknowledgedEchoMessageIds: readonly string[];
} => {
  let store = initialStore;
  let projector = initialProjector;
  let rootItemsChanged = false;
  const diffEvidences: ProjectedDiffEvidence[] = [];
  const acknowledgedEchoMessageIds: string[] = [];

  const applyEventFn = asyncSafeApplyDomainEvent;
  for (const ev of events) {
    const step = applyEventFn(store, ev);
    store = step.store;
    const proj = projectEntityStepToHistory(projector, step, options);
    projector = proj.state;
    if (proj.rootItemsChanged) rootItemsChanged = true;
    diffEvidences.push(...proj.diffEvidences);
    acknowledgedEchoMessageIds.push(...proj.acknowledgedEchoMessageIds);
  }

  const rootId = store.rootSessionId;
  const rootSlots = rootId ? (projector.slotsBySession.get(rootId) ?? []) : [];
  const rootMap = rootId ? (projector.itemMapBySession.get(rootId) ?? new Map()) : new Map();

  return {
    store,
    projector,
    rootItems: assembleSessionItems(rootSlots, rootMap),
    rootItemsChanged,
    diffEvidences,
    acknowledgedEchoMessageIds,
  };
};

import { applyDomainEvent as asyncSafeApplyDomainEvent } from './entity-store';
