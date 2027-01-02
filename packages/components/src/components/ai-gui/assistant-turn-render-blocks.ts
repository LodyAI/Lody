import { assistantItemIndex, assistantSource, activityEdits } from '../../lib/assistant-item-index';
import { displayItemHints, displayRevision } from '@lody/shared';
import type { MessageContent } from '@lody/shared';
import {
  buildAssistantMessageRenderItems,
  type AssistantMessageRenderItem,
} from './assistant-message-render-items';
import { isPendingPermissionRequest } from './permission-record';

type ToolCallMessage = Extract<MessageContent, { type: 'tool_call' }>;
type ThoughtMessage = Extract<MessageContent, { type: 'thought' }>;

export type AssistantToolCallRenderItem = Omit<AssistantMessageRenderItem, 'content'> & {
  content: ToolCallMessage;
};

export type AssistantThoughtRenderItem = Omit<AssistantMessageRenderItem, 'content'> & {
  content: ThoughtMessage;
};

export type AssistantActivityRenderItem = AssistantToolCallRenderItem | AssistantThoughtRenderItem;

export const isVisibleActivity = (entry: AssistantActivityRenderItem) =>
  entry.content.type === 'thought' || entry.content.kind !== 'think';

export type AssistantActivitySummary = {
  hasThought: boolean;
  commandCount: number;
  pendingApprovalCommandCount: number;
  pendingApprovalOtherCount: number;
  readFileCount: number;
  editFileCount: number;
  searchCount: number;
  fetchCount: number;
  otherCount: number;
};

export type AssistantTurnRenderBlock =
  | {
      kind: 'content';
      key: string;
      entry: AssistantMessageRenderItem;
    }
  | {
      kind: 'activity_group';
      key: string;
      entries: AssistantActivityRenderItem[];
      hasVisibleEntries: boolean;
      summary: AssistantActivitySummary;
    };

/**
 * One independently foldable region of an assistant turn.
 *
 * A turn is usually one segment. Approving a plan splits it: the agent asks to
 * leave plan mode from INSIDE a running turn, so the same turn goes on to
 * implement the plan it just proposed. A single region would fold the whole
 * implementation into the plan's `Worked for …` row — an approved plan would
 * appear to produce nothing.
 *
 * `blockRange` is a half-open `[start, end)` index range into `blocks`.
 */
export type AssistantTurnRenderSegment = {
  key: string;
  blockRange: readonly [number, number];
  workBlockKeys: ReadonlySet<string>;
  /** Index into `blocks` where this segment's work group goes; -1 if none. */
  firstWorkBlockIndex: number;
};

export type AssistantTurnRenderLayout = {
  /** Only these groups changed relative to the exact prior display revision. */
  changedGroups?: readonly number[];
  blocks: AssistantTurnRenderBlock[];
  segments: readonly AssistantTurnRenderSegment[];
  workBlockKeys: ReadonlySet<string>;
  firstWorkBlockIndex: number;
  entries: readonly AssistantMessageRenderItem[];
};

const getToolFilePaths = (toolCall: ToolCallMessage): string[] => {
  const paths = new Set<string>();
  for (const location of toolCall.locations ?? []) {
    if (location.path) paths.add(location.path);
  }
  for (const block of displayItemHints(toolCall)?.toolBlocks?.() ?? toolCall.content ?? []) {
    if (block.type === 'diff' && typeof block.path === 'string' && block.path)
      paths.add(block.path);
  }
  return [...paths];
};

/**
 * Whether a tool call is a shell-command step — the predicate behind the group
 * header's `commandCount`, shared with the row renderer so every row counted in
 * "Ran N commands" is the one that carries the "Ran" verb. `execute`/`bash`
 * always qualify; other kinds qualify only when the call actually carried a
 * command (a search's `terminal_command` pattern block does not make it one,
 * and reads keep their own verb). Output alone does not: a Claude tool such as
 * `TaskStop` or an MCP call returns a plain string, which history stores as
 * `terminal_output`, and counting it made "Ran TaskStop" one of the commands.
 */
export const isCommandToolCall = (toolCall: ToolCallMessage): boolean => {
  switch (toolCall.kind) {
    case 'execute':
    case 'bash':
      return true;
    case 'read':
    case 'edit':
    case 'write':
    case 'delete':
    case 'move':
    case 'search':
    case 'fetch':
    case 'think':
    case 'switch_mode':
      return false;
    default:
      break;
  }
  return Boolean(
    (displayItemHints(toolCall)?.toolBlocks?.() ?? toolCall.content)?.some(
      (block) => block.type === 'terminal_command'
    )
  );
};

export const summarizeAssistantActivity = (
  entries: readonly AssistantActivityRenderItem[]
): AssistantActivitySummary => {
  const readPaths = new Set<string>();
  const editPaths = new Set<string>();
  let readCallsWithoutPaths = 0;
  let editCallsWithoutPaths = 0;
  let commandCount = 0;
  let pendingApprovalCommandCount = 0;
  let pendingApprovalOtherCount = 0;
  let searchCount = 0;
  let fetchCount = 0;
  let otherCount = 0;

  let hasThought = false;

  for (const { content } of entries) {
    if (content.type === 'thought' || content.kind === 'think') {
      hasThought = true;
      continue;
    }
    const toolCall = content;
    if (isPendingPermissionRequest(toolCall.permissionRequest)) {
      if (isCommandToolCall(toolCall)) {
        pendingApprovalCommandCount += 1;
      } else {
        pendingApprovalOtherCount += 1;
      }
      continue;
    }

    switch (toolCall.kind) {
      case 'execute':
      case 'bash':
        commandCount += 1;
        break;
      case 'read': {
        const paths = getToolFilePaths(toolCall);
        if (paths.length === 0) {
          readCallsWithoutPaths += 1;
        } else {
          for (const path of paths) readPaths.add(path);
        }
        break;
      }
      case 'edit':
      case 'write':
      case 'delete':
      case 'move': {
        const paths = getToolFilePaths(toolCall);
        if (paths.length === 0) {
          editCallsWithoutPaths += 1;
        } else {
          for (const path of paths) editPaths.add(path);
        }
        break;
      }
      case 'search':
        searchCount += 1;
        break;
      case 'fetch':
        fetchCount += 1;
        break;
      default: {
        if (isCommandToolCall(toolCall)) {
          commandCount += 1;
        } else {
          otherCount += 1;
        }
      }
    }
  }

  return {
    hasThought,
    commandCount,
    pendingApprovalCommandCount,
    pendingApprovalOtherCount,
    readFileCount: readPaths.size + readCallsWithoutPaths,
    editFileCount: editPaths.size + editCallsWithoutPaths,
    searchCount,
    fetchCount,
    otherCount,
  };
};

const isActivityGroupEntry = (
  entry: AssistantMessageRenderItem
): entry is AssistantActivityRenderItem =>
  entry.content.type === 'thought' ||
  (entry.content.type === 'tool_call' &&
    entry.content.kind !== 'switch_mode' &&
    entry.content.activityKind === undefined);

const buildActivityGroupKey = (messageId: string, first: AssistantActivityRenderItem): string => {
  const suffix = first.content.type === 'tool_call' ? first.content.toolCallId : first.itemIndex;
  return `activity-group:${messageId}:${first.itemIndex}:${suffix}`;
};

const buildAssistantTurnRenderBlocksFromEntries = (
  messageId: string,
  entries: readonly AssistantMessageRenderItem[]
): AssistantTurnRenderBlock[] => {
  const blocks: AssistantTurnRenderBlock[] = [];
  let pendingActivityEntries: AssistantActivityRenderItem[] = [];

  const flushActivityGroup = () => {
    const first = pendingActivityEntries[0];
    if (!first) return;
    blocks.push({
      kind: 'activity_group',
      key: buildActivityGroupKey(messageId, first),
      entries: pendingActivityEntries,
      hasVisibleEntries: pendingActivityEntries.some(isVisibleActivity),
      summary: summarizeAssistantActivity(pendingActivityEntries),
    });
    pendingActivityEntries = [];
  };

  for (const entry of entries) {
    if (entry.content.type === 'available_commands') {
      continue;
    }
    if (isActivityGroupEntry(entry)) {
      pendingActivityEntries.push(entry);
      continue;
    }

    flushActivityGroup();
    blocks.push({
      kind: 'content',
      key: `content:${messageId}:${entry.itemIndex}:${entry.content.type}`,
      entry,
    });
  }

  flushActivityGroup();
  return blocks;
};

export const buildAssistantTurnRenderBlocks = (
  messageId: string,
  items: readonly MessageContent[]
): AssistantTurnRenderBlock[] =>
  buildAssistantTurnRenderBlocksFromEntries(messageId, buildAssistantMessageRenderItems(items));

/**
 * The plan-approval card, which closes a segment (see `AssistantTurnRenderSegment`).
 *
 * Matched on the ACP tool KIND, never on a title — the bundled adapters word it
 * differently for the same event (Claude's `ExitPlanMode` renders "Ready to
 * code?", Codex's plan review renders "Implement this plan?"), and both are the
 * one thing this cares about: the user was asked to let a running turn start
 * implementing. An agent that emits `switch_mode` for some other mode change
 * just gets an extra region, which is harmless.
 */
const isPlanExitBlock = (block: AssistantTurnRenderBlock | undefined): boolean =>
  block?.kind === 'content' &&
  block.entry.content.type === 'tool_call' &&
  block.entry.content.kind === 'switch_mode';

/**
 * Half-open `[start, end)` block ranges, cut AFTER each plan-exit card so the
 * card stays with the plan it closes and the approved work starts a new region.
 */
const buildSegmentBlockRanges = (
  blocks: readonly AssistantTurnRenderBlock[]
): Array<readonly [number, number]> => {
  const ranges: Array<readonly [number, number]> = [];
  let start = 0;
  for (let index = 0; index < blocks.length; index += 1) {
    if (isPlanExitBlock(blocks[index])) {
      ranges.push([start, index + 1]);
      start = index + 1;
    }
  }
  // A turn ending exactly on the card leaves no trailing segment to add.
  if (start < blocks.length) {
    ranges.push([start, blocks.length]);
  }
  return ranges.length > 0 ? ranges : [[0, blocks.length]];
};

/**
 * Items that are never folded into a turn's work region: attachments the agent
 * produced, the plan surfaces, the goal marker, and the "Exited Plan Mode"
 * switch that closes a plan turn.
 *
 * ONE list, used for both questions it answers — "does this item fold?" and
 * "is this item part of the tail that trails the answer?". They were two lists
 * (the tail one held only `image_group` and `switch_mode`), so a turn ending in
 * a `file` or a `proposed_plan` found no trailing tail, reported no visible
 * answer text, and folded the answer itself into "Worked for …". Attachments
 * now sort BELOW the plan, which puts a `file` last far more often, so the two
 * lists have to agree.
 */
const isNeverCollapsedAssistantItem = (content: MessageContent | undefined): boolean =>
  content?.type === 'image_group' ||
  content?.type === 'image' ||
  content?.type === 'file' ||
  content?.type === 'plan' ||
  content?.type === 'goal' ||
  content?.type === 'proposed_plan' ||
  // A warning/failure the stream folded back onto its emitting turn trails the
  // answer the same way an attachment does. Left out, a turn that ends in one
  // reports no visible answer and folds its own reply into "Worked for …".
  content?.type === 'system_notice' ||
  (content?.type === 'tool_call' && content.kind === 'switch_mode');

// Find the final contiguous answer once per segment. An activity group
// always interrupts text, so its individual entries never need flattening.
const answerStart = (
  blocks: readonly AssistantTurnRenderBlock[],
  [start, end]: readonly [number, number]
) => {
  let index = end;
  while (index > start) {
    const block = blocks[index - 1];
    if (block?.kind !== 'content' || !isNeverCollapsedAssistantItem(block.entry.content)) break;
    index--;
  }
  while (index > start) {
    const block = blocks[index - 1];
    if (block?.kind !== 'content' || block.entry.content.type !== 'text') break;
    index--;
  }
  return index;
};

/**
 * Whether a finished segment leaves real assistant content visible outside `workBlockKeys`.
 * A trailing `system_notice` alone (e.g. `chat_failed`) is not an answer, so failed turns
 * without prose keep their tool activity expanded instead of collapsing into "Worked for …".
 */
export function hasCollapsibleFinalAssistantContent(
  blocks: readonly AssistantTurnRenderBlock[],
  workBlockKeys: ReadonlySet<string>,
  [start, end]: readonly [number, number] = [0, blocks.length]
): boolean {
  for (let index = start; index < end; index += 1) {
    const block = blocks[index];
    if (!block || workBlockKeys.has(block.key)) continue;
    if (block.kind === 'content' && block.entry.content.type === 'system_notice') continue;
    return true;
  }
  return false;
}

const liveLayouts = new WeakMap<readonly unknown[], AssistantTurnRenderLayout>();

// In a live, unsorted turn, inline groups are ordered by source index.
// Task previews live outside the groups. A tool update can affect the
// whole group's summary (e.g. duplicate paths), but no other group.
function updateActivities(
  messageId: string,
  items: readonly MessageContent[],
  prior: AssistantTurnRenderLayout,
  changes: readonly number[]
): AssistantTurnRenderLayout | undefined {
  if (prior.segments.length !== 1 || prior.segments[0]?.key !== `segment:${messageId}:0`) return;
  const groups = new Set<number>();
  let entries: AssistantMessageRenderItem[] | undefined;
  for (const index of changes) {
    const content = items[index]!;
    if (content.type === 'subagent_task') continue;
    let low = 0,
      high = prior.blocks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const block = prior.blocks[mid]!;
      const last = block.kind === 'content' ? block.entry : block.entries.at(-1)!;
      if (last.itemIndex < index) low = mid + 1;
      else high = mid;
    }
    const group = prior.blocks[low];
    if (group?.kind !== 'activity_group') return;
    const old = group.entries.find((entry) => entry.itemIndex === index);
    if (!old) return;
    entries ??= prior.entries.slice();
    entries[old.displayIndex] = { ...old, content };
    groups.add(low);
  }
  if (!entries) return { ...prior, changedGroups: [] };
  const blocks = prior.blocks.slice();
  for (const index of groups) {
    const group = blocks[index]!;
    if (group.kind !== 'activity_group') return;
    const updated = group.entries.map(
      (entry) => entries[entry.displayIndex] as AssistantActivityRenderItem
    );
    blocks[index] = { ...group, entries: updated, summary: summarizeAssistantActivity(updated) };
  }
  return { ...prior, blocks, entries, changedGroups: [...groups] };
}

// A rendered segment without a plan has source order. Only the last
// activity group can absorb an appended tool. Rebuild that boundary and
// the changed suffix, sharing earlier blocks without mutating old rows.
function extendLiveLayout(
  messageId: string,
  items: readonly MessageContent[],
  prior: AssistantTurnRenderLayout,
  start: number
): AssistantTurnRenderLayout | undefined {
  const segment = prior.segments[0];
  if (prior.segments.length !== 1 || segment?.key !== `segment:${messageId}:0`) return;
  let entryEnd = prior.entries.length;
  let blockEnd = prior.blocks.length;
  while (entryEnd > 0 && prior.entries[entryEnd - 1]!.itemIndex >= start) entryEnd--;
  while (blockEnd > 0) {
    const block = prior.blocks[blockEnd - 1]!;
    const first = block.kind === 'content' ? block.entry : block.entries[0]!;
    if (first.itemIndex < start) break;
    blockEnd--;
  }
  const suffix = buildAssistantMessageRenderItems(items.slice(start)).map((entry) => ({
    ...entry,
    itemIndex: start + entry.itemIndex,
    displayIndex: entryEnd + entry.displayIndex,
  }));
  const entries = prior.entries.slice(0, entryEnd);
  for (const entry of suffix) entries.push(entry);
  const boundary = prior.blocks[blockEnd - 1];
  const firstVisible = suffix.find((entry) => entry.content.type !== 'available_commands');
  let rebuildFrom = entryEnd;
  if (
    boundary?.kind === 'activity_group' &&
    (boundary.entries.at(-1)!.itemIndex >= start ||
      (firstVisible && isActivityGroupEntry(firstVisible)))
  ) {
    rebuildFrom = boundary.entries[0]!.displayIndex;
    blockEnd--;
  }
  const blocks = prior.blocks.slice(0, blockEnd);
  const tail = buildAssistantTurnRenderBlocksFromEntries(messageId, entries.slice(rebuildFrom));
  for (const block of tail) blocks.push(block);
  const removed = prior.blocks
    .slice(blockEnd)
    .filter((block) => segment.workBlockKeys.has(block.key));
  const added = tail.filter(
    (block) =>
      block.kind === 'activity_group' ||
      (block.entry.content.type === 'text' && block.entry.content.messagePhase === 'commentary')
  );
  let workBlockKeys = segment.workBlockKeys;
  if (removed.length !== added.length || added.some((block, i) => block.key !== removed[i]?.key)) {
    const keys = new Set(workBlockKeys);
    for (const block of removed) keys.delete(block.key);
    for (const block of added) keys.add(block.key);
    workBlockKeys = keys;
  }
  const firstWorkBlockIndex =
    segment.firstWorkBlockIndex >= 0 && segment.firstWorkBlockIndex < blockEnd
      ? segment.firstWorkBlockIndex
      : added[0]
        ? blockEnd + tail.indexOf(added[0])
        : -1;
  return {
    entries,
    blocks,
    workBlockKeys,
    firstWorkBlockIndex,
    segments: [
      { key: segment.key, blockRange: [0, blocks.length], workBlockKeys, firstWorkBlockIndex },
    ],
  };
}

export const buildAssistantTurnRenderLayout = (
  messageId: string,
  items: readonly MessageContent[],
  isTurnFinished: boolean
): AssistantTurnRenderLayout => {
  const source = assistantSource(items);
  const revision = !isTurnFinished && displayRevision(source);
  if (!revision || assistantItemIndex(items)?.hasPlanSurface)
    return fullTurnLayout(messageId, items, isTurnFinished);
  const previous = revision.previous?.deref();
  const prior = previous && liveLayouts.get(previous);
  const edits = prior && activityEdits(source);
  const result =
    (prior && edits ? updateActivities(messageId, items, prior, edits) : undefined) ??
    (prior && previous && revision.unchanged >= previous.length - 1
      ? extendLiveLayout(messageId, items, prior, revision.unchanged)
      : undefined) ??
    fullTurnLayout(messageId, items, false);
  liveLayouts.set(source, result);
  return result;
};

const fullTurnLayout = (
  messageId: string,
  items: readonly MessageContent[],
  isTurnFinished: boolean
): AssistantTurnRenderLayout => {
  const entries = buildAssistantMessageRenderItems(items);
  const blocks = buildAssistantTurnRenderBlocksFromEntries(messageId, entries);
  const ranges = buildSegmentBlockRanges(blocks);

  const segments: AssistantTurnRenderSegment[] = ranges.map((blockRange, segmentIndex) => {
    const key = `segment:${messageId}:${segmentIndex}`;

    // Keep the last content block visible even when the reply has no final prose.
    const visibleFrom = isTurnFinished
      ? Math.min(answerStart(blocks, blockRange), blockRange[1] - 1)
      : blockRange[0];
    const segmentWorkBlockKeys = new Set<string>();
    let firstWorkBlockIndex = -1;
    for (let index = blockRange[0]; index < blockRange[1]; index += 1) {
      const block = blocks[index];
      if (!block) continue;
      const isLiveCommentary =
        !isTurnFinished &&
        block.kind === 'content' &&
        block.entry.content.type === 'text' &&
        block.entry.content.messagePhase === 'commentary';
      if (
        block.kind !== 'activity_group' &&
        !isLiveCommentary &&
        (index >= visibleFrom || isNeverCollapsedAssistantItem(block.entry.content))
      )
        continue;
      segmentWorkBlockKeys.add(block.key);
      if (firstWorkBlockIndex === -1) {
        firstWorkBlockIndex = index;
      }
    }
    return { key, blockRange, workBlockKeys: segmentWorkBlockKeys, firstWorkBlockIndex };
  });

  const first = segments[0];
  if (segments.length === 1 && first) {
    return {
      blocks,
      segments,
      workBlockKeys: first.workBlockKeys,
      firstWorkBlockIndex: first.firstWorkBlockIndex,
      entries,
    };
  }
  const workBlockKeys = new Set<string>();
  for (const segment of segments) {
    for (const key of segment.workBlockKeys) {
      workBlockKeys.add(key);
    }
  }

  return {
    blocks,
    segments,
    workBlockKeys,
    firstWorkBlockIndex: blocks.findIndex((block) => workBlockKeys.has(block.key)),
    entries,
  };
};
