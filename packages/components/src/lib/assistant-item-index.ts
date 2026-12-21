import { displayRevision } from '@lody/shared';
import { normalizeMessageContent } from '../components/ai-gui/message-content-guards';
import { firstTextOf, proseLengthOf, SUMMARY_PROSE_LIMIT } from './conversation-prose';
import type { TurnSummary } from './conversation-view/types';

type Facts = TurnSummary & {
  normalized: boolean;
  hasTasks: boolean;
  hasNotices: boolean;
  hasPlanSurface: boolean;
};
type Index = { all: Facts; beforeLast: Facts };
const indexes = new WeakMap<readonly unknown[], Index>();

// Keep two checkpoints: appends resume after the last item, while token
// updates replace that item. Neither checkpoint retains an earlier array.
export function assistantItemIndex(items: readonly unknown[] | undefined): Facts | undefined {
  if (!items) return;
  const cached = indexes.get(items);
  if (cached) return cached.all;
  const revision = displayRevision(items);
  if (!revision) return;
  const previous = revision.previous?.deref();
  const prior = previous && indexes.get(previous);
  let start = 0;
  let all: Facts = {
    normalized: true,
    hasTasks: false,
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
  for (let i = start; i < items.length; i++) {
    if (i === items.length - 1) beforeLast = { ...all };
    const raw = items[i];
    const item = normalizeMessageContent(raw);
    if (!item || item !== raw) all.normalized = false;
    if (!item) continue;
    if (item.type === 'tool_call') all.toolCalls++;
    if (item.type === 'thought') all.thoughts++;
    if (item.type === 'subagent_task') all.hasTasks = true;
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
