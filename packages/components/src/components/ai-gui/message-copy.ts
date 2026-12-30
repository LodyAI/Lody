import { yieldConversationWork } from '@/lib/yield-conversation-work';
import {
  displayItemHints,
  applyTextRewrites,
  sanitizeMessageTextSpans,
  stripAssistantDirectives,
  type MessageContent,
  type MessageTextSpan,
  type MessageTextSpanKind,
} from '@lody/shared';
import { normalizeSessionLinksForExport } from '@lody/shared/session-link-export';
import { restoreMessageQuoteDrafts, type PastedTextDraft } from '@/lib/pasted-text-draft';
import {
  reconstructComposerDraftFromAttachmentSpans,
  type ComposerAttachmentMentionItem,
} from '@/components/mentions/mention-attachment-source';
import type { PersistedMentionRange } from '@/components/mentions/mention-persistence';
import { formatFileSize } from '@/lib/session-file-presentation';

export const USER_TEXT_RENDER_LINE_LIMIT = 10;
export const USER_TEXT_RENDER_CHAR_LIMIT = 900;

// Copyable text = plain `text` answers plus `proposed_plan` markdown. The plan
// is the meaningful payload of a plan-only turn, so the message-footer copy
// button must pick it up to stay consistent with every other message's copy
// action (a plan-only message would otherwise show no footer copy button).
// Extend the dispatch here when another content variant carries copyable text.
const getCopyableItemText = (content: MessageContent, stripDirectives = false): string => {
  if (content.type === 'text') {
    return stripDirectives ? stripAssistantDirectives(content.text) : content.text;
  }
  return content.type === 'proposed_plan' ? content.markdown : '';
};

// The footer only needs to know whether the action is available. Assemble
// the complete, ordered text on the copy gesture, including folded prose.
export const hasCopyableProse = (
  items: readonly MessageContent[],
  options?: { stripDirectives?: boolean }
) => items.some((item) => getCopyableItemText(item, options?.stripDirectives).trim().length > 0);

function readCopyText(item: MessageContent, stripDirectives = false) {
  if (item.type !== 'text' && item.type !== 'proposed_plan') return '';
  const raw = displayItemHints(item)?.readForCopy?.() ?? getCopyableItemText(item);
  return stripDirectives && item.type === 'text' ? stripAssistantDirectives(raw) : raw;
}

export const getTextContentFromMessageItems = (
  items: MessageContent[],
  options?: { stripDirectives?: boolean }
): string => {
  const coordinatorBodies = items
    .filter(
      (item): item is Extract<MessageContent, { type: 'bot_message' }> =>
        item.type === 'bot_message'
    )
    .map((item) => item.body.trim())
    .filter((text) => text.length > 0);
  if (coordinatorBodies.length > 0) return coordinatorBodies.join('\n\n');
  const stripDirectives = options?.stripDirectives === true;
  return items
    .map((item) => readCopyText(item, stripDirectives))
    .filter((text) => text.trim().length > 0)
    .join('\n\n');
};

export async function collectReplyText(
  items: MessageContent[],
  options?: { stripDirectives?: boolean }
): Promise<string> {
  const parts: string[] = [];
  const stripDirectives = options?.stripDirectives === true;
  // A display getter can go empty after disposal or see a newer revision.
  // Validate across yields before handing any data to the clipboard.
  let watch: { validate(): void; dispose(): void } | undefined;
  try {
    let started = performance.now();
    for (const item of items) {
      watch ??= displayItemHints(item)?.watchCopy?.();
      const text = readCopyText(item, stripDirectives);
      if (text.trim()) parts.push(text);
      if (performance.now() - started >= 4) {
        await yieldConversationWork();
        started = performance.now();
      }
    }
    watch?.validate();
    return parts.join('\n\n');
  } finally {
    watch?.dispose();
  }
}

export function extractTurnAttachmentMentionItems(
  items: readonly MessageContent[]
): ComposerAttachmentMentionItem[] {
  const attachments: ComposerAttachmentMentionItem[] = [];
  for (const item of items) {
    if (item.type === 'image') {
      const attachmentIndex = attachments.length;
      attachments.push({
        id: `turn-att:${attachmentIndex}`,
        kind: 'image',
        name: item.fileName ?? `image-${attachmentIndex + 1}.png`,
        sizeLabel: formatFileSize(item.sizeBytes),
        ordinal: attachmentIndex + 1,
        attachmentIndex,
        source: 'restored',
      });
    } else if (item.type === 'image_group') {
      for (const image of item.images) {
        const attachmentIndex = attachments.length;
        attachments.push({
          id: `turn-att:${attachmentIndex}`,
          kind: 'image',
          name: image.fileName ?? `image-${attachmentIndex + 1}.png`,
          sizeLabel: formatFileSize(image.sizeBytes),
          ordinal: attachmentIndex + 1,
          attachmentIndex,
          source: 'restored',
        });
      }
    } else if (item.type === 'file') {
      const attachmentIndex = attachments.length;
      attachments.push({
        id: `turn-att:${attachmentIndex}`,
        kind: 'file',
        name: item.fileName,
        sizeLabel: formatFileSize(item.sizeBytes),
        ordinal: attachmentIndex + 1,
        attachmentIndex,
        source: 'restored',
      });
    } else if (
      typeof item === 'object' &&
      item !== null &&
      'type' in item &&
      (item as { type?: unknown }).type === 'local_attachment'
    ) {
      const local = item as unknown as {
        kind: 'image' | 'file';
        fileName: string;
        sizeBytes: number;
      };
      const attachmentIndex = attachments.length;
      attachments.push({
        id: `turn-att:${attachmentIndex}`,
        kind: local.kind,
        name: local.fileName,
        sizeLabel: formatFileSize(local.sizeBytes),
        ordinal: attachmentIndex + 1,
        attachmentIndex,
        source: 'restored',
      });
    }
  }
  return attachments;
}

export function getMessageQuoteEditDraft(
  items: MessageContent[],
  options?: { restoreInlineAttachments?: boolean }
): {
  text: string;
  drafts: PastedTextDraft[];
  attachmentMentions: PersistedMentionRange[];
  attachmentItems: ComposerAttachmentMentionItem[];
} {
  let text = '';
  const drafts: PastedTextDraft[] = [];
  const attachmentMentions: PersistedMentionRange[] = [];
  const attachmentItems = options?.restoreInlineAttachments
    ? extractTurnAttachmentMentionItems(items)
    : [];
  for (const item of items) {
    const value = getCopyableItemText(item);
    if (!value.trim()) continue;
    if (text) text += '\n\n';
    const rawSpans = item.type === 'text' ? sanitizeMessageTextSpans(value, item.spans) : undefined;
    const attachmentReconstructed =
      options?.restoreInlineAttachments && attachmentItems.length > 0
        ? reconstructComposerDraftFromAttachmentSpans({
            text: value,
            spans: rawSpans,
            attachments: attachmentItems,
          })
        : { text: value, attachmentMentions: [], remainingSpans: rawSpans };
    const baseOffset = text.length;
    attachmentMentions.push(
      ...attachmentReconstructed.attachmentMentions.map((range) => ({
        ...range,
        start: range.start + baseOffset,
        end: range.end + baseOffset,
      }))
    );
    const restored = restoreMessageQuoteDrafts(
      attachmentReconstructed.text,
      attachmentReconstructed.remainingSpans
    );
    drafts.push(
      ...restored.drafts.map((draft) => ({
        ...draft,
        start: draft.start + baseOffset,
        end: draft.end + baseOffset,
      }))
    );
    // Shift attachmentMentions in this item if an earlier quote span inside the same item shrank
    if (restored.drafts.length > 0 && attachmentReconstructed.attachmentMentions.length > 0) {
      // Quote spans and attachment spans do not overlap; re-locate tokens if quote compression shifted offsets
      const quoteSpans = (attachmentReconstructed.remainingSpans ?? []).filter(
        (s) => s.kind === 'message_quote'
      );
      if (quoteSpans.length > 0) {
        for (
          let i = attachmentMentions.length - attachmentReconstructed.attachmentMentions.length;
          i < attachmentMentions.length;
          i += 1
        ) {
          const current = attachmentMentions[i]!;
          const localStart = current.start - baseOffset;
          let delta = 0;
          quoteSpans.forEach((qs, qIdx) => {
            const qDraft = restored.drafts[qIdx];
            if (qDraft && qs.end <= localStart) {
              delta += qDraft.displayText.length - (qs.end - qs.start);
            }
          });
          if (delta !== 0) {
            attachmentMentions[i] = {
              ...current,
              start: current.start + delta,
              end: current.end + delta,
            };
          }
        }
      }
    }
    text += restored.text;
  }
  return { text, drafts, attachmentMentions, attachmentItems };
}

/**
 * Span kinds that are copied as what the user wrote, not as what the agent read.
 *
 * Only `agent_role`. Its rewritten region is a reference addressed to the
 * agent ("[Agent Role: … (agentRoleId: …)]") that means nothing outside this
 * conversation, while the chip on screen says `@Reviewer` —
 * so copying the bubble has to produce the latter.
 *
 * The other kinds stay expanded on purpose: a pasted-text span IS the content
 * the user wants when they copy, and a skill or session mention expands to a
 * path or a `lody://session/` link that remains meaningful pasted elsewhere.
 */
const COPY_AS_LABEL_SPAN_KINDS: ReadonlySet<MessageTextSpanKind> = new Set(['agent_role', 'bot']);

/**
 * Replace those regions with their label, so the copied text reads like the
 * bubble. The label omits the `@` (the chip's glyph carries the type), so it is
 * put back here — the composer form is what the reader recognises.
 */
export const collapseMentionSpansForCopy = (
  text: string,
  spans: readonly MessageTextSpan[] | undefined
): string => {
  const resolved = sanitizeMessageTextSpans(text, spans)?.filter((span) =>
    COPY_AS_LABEL_SPAN_KINDS.has(span.kind)
  );
  if (!resolved || resolved.length === 0) return text;

  // Offsets are described against the original text and spliced in one pass, so
  // this path never chains its own offset math.
  return applyTextRewrites(
    text,
    resolved.map(({ start, end, label }) => ({ start, end, replacement: `@${label}` }))
  ).text;
};

/**
 * The text a copy action should produce.
 *
 * Deliberately not `getTextContentFromMessageItems`: that one also seeds
 * edit-and-resend, where the composer must get the text the agent actually
 * received — a `@Reviewer` token with no committed mention range would be sent
 * verbatim as a word.
 */
export const getCopyTextFromMessageItems = (
  items: MessageContent[],
  workspaceId?: string
): string =>
  items
    .map((content) =>
      content.type === 'text'
        ? collapseMentionSpansForCopy(content.text, content.spans)
        : getCopyableItemText(content)
    )
    .map((text) => normalizeSessionLinksForExport(text, workspaceId))
    .filter((text) => text.trim().length > 0)
    .join('\n\n');

export const hasTextContentFromMessageItems = (items: MessageContent[]): boolean =>
  items.some((content) => content.type === 'text' && content.text.trim().length > 0);

/**
 * The slice of a user message shown before "Show more", measured in what the
 * reader actually sees rather than in raw characters.
 *
 * A mention span costs its LABEL, not its text. That distinction is the whole
 * point for pasted text: a paste only becomes a draft above
 * `LARGE_PASTED_TEXT_MIN_CHAR_COUNT` (1024) characters, which is already past
 * this 900-character budget, so charging it by its raw length guaranteed that
 * every collapsed message containing a paste cut somewhere inside the blob.
 * The span then failed its `end <= text.length` check, was dropped, and the
 * bubble rendered 900 characters of raw pasted log — the exact thing the chip
 * exists to hide, shown only in the collapsed state.
 *
 * So a span is never cut. It is taken whole into the output text (the chip
 * covers that region, and expanding reveals it) while costing only its label
 * against the budget. Newlines inside a span do not count toward the line limit
 * for the same reason: a collapsed blob occupies one chip, not forty lines.
 */
export const getUserTextRenderSlice = (
  text: string,
  spans?: readonly { start: number; end: number; label: string }[]
): { text: string; spans?: MessageTextSpan[]; isTruncated: boolean } => {
  // No spans is not a special case: the loop below simply does not run, and the
  // tail slice past it is exactly the whole-text slice such a message needs.
  const resolved = sanitizeMessageTextSpans(text, spans) ?? [];

  let out = '';
  let copiedTo = 0;
  let charsUsed = 0;
  let linesUsed = 0;
  const keptSpans: MessageTextSpan[] = [];

  for (const span of resolved) {
    const run = sliceUserTextRun(
      text.slice(copiedTo, span.start),
      USER_TEXT_RENDER_CHAR_LIMIT - charsUsed,
      linesUsed
    );
    out += run.text;
    charsUsed += run.text.length;
    linesUsed += run.lineBreaks;
    if (run.isTruncated) {
      return { text: out, spans: keptSpans.length > 0 ? keptSpans : undefined, isTruncated: true };
    }

    // The label is what this region costs the reader; the region itself comes
    // along whole so the chip has something to cover.
    if (charsUsed + span.label.length > USER_TEXT_RENDER_CHAR_LIMIT) {
      return { text: out, spans: keptSpans.length > 0 ? keptSpans : undefined, isTruncated: true };
    }
    keptSpans.push({ ...span, start: out.length, end: out.length + (span.end - span.start) });
    out += text.slice(span.start, span.end);
    charsUsed += span.label.length;
    copiedTo = span.end;
  }

  const tail = sliceUserTextRun(
    text.slice(copiedTo),
    USER_TEXT_RENDER_CHAR_LIMIT - charsUsed,
    linesUsed
  );
  out += tail.text;
  return {
    text: out,
    spans: keptSpans.length > 0 ? keptSpans : undefined,
    isTruncated: tail.isTruncated,
  };
};

/** Cuts one span-free run at whichever of the two budgets runs out first. */
const sliceUserTextRun = (
  text: string,
  charBudget: number,
  linesUsed: number
): { text: string; isTruncated: boolean; lineBreaks: number } => {
  const charLimitEnd = Math.max(0, Math.min(text.length, charBudget));
  let lineBreaks = 0;

  for (let index = 0; index < charLimitEnd; index += 1) {
    if (text.charCodeAt(index) !== 10) continue;
    lineBreaks += 1;
    if (linesUsed + lineBreaks >= USER_TEXT_RENDER_LINE_LIMIT) {
      return { text: text.slice(0, index), isTruncated: true, lineBreaks };
    }
  }

  if (charLimitEnd < text.length) {
    return { text: text.slice(0, charLimitEnd), isTruncated: true, lineBreaks };
  }
  return { text, isTruncated: false, lineBreaks };
};
