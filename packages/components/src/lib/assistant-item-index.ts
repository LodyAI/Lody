import { displayRevision } from '@lody/shared';
import { normalizeMessageContent } from '../components/ai-gui/message-content-guards';
import { firstTextOf, proseLengthOf, SUMMARY_PROSE_LIMIT } from './conversation-prose';
import type { TurnSummary } from './conversation-view/types';

type Facts = TurnSummary & {
  normalized: boolean;
  taskIndices: readonly number[];
  hasNotices: boolean;
  hasPlanSurface: boolean;
};
type Index = { all: Facts; beforeLast: Facts };
const indexes = new WeakMap<readonly unknown[], Index>();

// Attaching on-demand child history must preserve the reader's revision.
// Only task objects change, and they never appear in the inline blocks.
const sources = new WeakMap<readonly unknown[], readonly unknown[]>();
export function assistantSource(items: readonly unknown[]) {
  return sources.get(items) ?? items;
}
export function attachTaskHistories<T>(
  items: readonly T[],
  indices: readonly number[],
  attach: (task: T) => T
) {
  const mapped = items.slice();
  for (const i of indices) mapped[i] = attach(items[i]!);
  sources.set(mapped, items);
  return mapped;
}

// These edits cannot change prose, task positions, counts or plan ordering.
export function activityEdits(items: readonly unknown[]) {
  const source = assistantSource(items);
  const revision = displayRevision(source);
  const previous = revision?.previous?.deref();
  if (!previous || previous.length !== source.length || !revision?.changed?.length) return;
  for (const index of revision.changed) {
    const before = normalizeMessageContent(previous[index]);
    const after = normalizeMessageContent(source[index]);
    if (!before || !after || after !== source[index] || before.type !== after.type) return;
    if (after.type === 'subagent_task') continue;
    if (
      before.type !== 'tool_call' ||
      after.type !== 'tool_call' ||
      before.kind !== after.kind ||
      before.toolCallId !== after.toolCallId ||
      after.kind === 'switch_mode' ||
      before.activityKind !== undefined ||
      after.activityKind !== undefined
    )
      return;
  }
  return revision.changed;
}

// Keep two checkpoints: appends resume after the last item, while token
// updates replace that item. Neither checkpoint retains an earlier array.
export function assistantItemIndex(items: readonly unknown[] | undefined): Facts | undefined {
  if (!items) return;
  items = assistantSource(items);
  const cached = indexes.get(items);
  if (cached) return cached.all;
  const revision = displayRevision(items);
  if (!revision) return;
  const previous = revision.previous?.deref();
  const prior = previous && indexes.get(previous);
  if (prior?.all.normalized && activityEdits(items)) {
    indexes.set(items, prior);
    return prior.all;
  }
  let start = 0;
  let all: Facts = {
    normalized: true,
    taskIndices: [],
    hasNotices: false,
    hasPlanSurface: false,
    toolCalls: 0,
    thoughts: 0,
    textChars: 0,
    headText: '',
  };
  if (previous && prior && revision.unchanged >= previous.length - 1) {
    start = revision.unchanged;
    all = { ...(start === previous.length ? prior.all : prior.beforeLast) };
  }
  let beforeLast = all;
  let taskIndices: number[] | undefined;
  for (let i = start; i < items.length; i++) {
    if (i === items.length - 1) beforeLast = { ...all };
    const raw = items[i];
    const item = normalizeMessageContent(raw);
    if (!item || item !== raw) all.normalized = false;
    if (!item) continue;
    if (item.type === 'tool_call') all.toolCalls++;
    if (item.type === 'thought') all.thoughts++;
    if (item.type === 'subagent_task') {
      if (!taskIndices || i === items.length - 1) taskIndices = all.taskIndices.slice();
      taskIndices.push(i);
      all.taskIndices = taskIndices;
    }
    if (item.type === 'system_notice') all.hasNotices = true;
    if (item.type === 'proposed_plan' || (item.type === 'tool_call' && item.kind === 'switch_mode'))
      all.hasPlanSurface = true;
    if (!all.headText && item.type === 'text') all.headText = firstTextOf([item]) ?? '';
    if (all.textChars < SUMMARY_PROSE_LIMIT)
      all.textChars = Math.min(
        SUMMARY_PROSE_LIMIT,
        all.textChars + proseLengthOf({ items: [item] })
      );
  }
  indexes.set(items, { all, beforeLast });
  return all;
}
