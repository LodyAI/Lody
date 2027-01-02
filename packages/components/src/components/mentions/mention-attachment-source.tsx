import * as React from 'react';
import * as stylex from '@stylexjs/stylex';
import { Image as ImageIcon } from 'lucide-react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  formatInlineAttachmentPromptReference,
  parseInlineAttachmentSpanIndex,
  type MessageTextSpan,
  type TextRewrite,
} from '@lody/shared';
import type { ComposerInlineAttachmentChipDetail } from '@lody/plugin-sdk/client';
import { MonochromeFileIcon } from '@/components/icons/file-icons';
import type { Mention, MentionChip, MentionInsertRequest } from '@/ui/mention/index';
import {
  MENTION_CHIP_CLASS_NAME,
  MENTION_ICON_CLASS_NAME,
  wrapPastedTextChipLabel,
} from './mention-chips';
import type { PersistedMentionRange } from './mention-persistence';
import { scoreMentionMatch } from './mention-rank';

export const COMPOSER_ATTACHMENT_DRAG_MIME = 'application/x-lody-composer-attachment';

export type ComposerAttachmentAddSource = 'paste' | 'drop' | 'picker' | 'restored';

export type ComposerAttachmentMentionItem = {
  id: string;
  kind: 'image' | 'file';
  name: string;
  sizeLabel?: string;
  previewUrl?: string;
  /** 1-based ordinal across the composer's attachments (images first, then files). */
  ordinal: number;
  /** 0-based index stored in `MessageTextSpan.target`. */
  attachmentIndex: number;
  source?: ComposerAttachmentAddSource;
};

const styles = stylex.create({
  thumb: {
    width: '1.05em',
    height: '1.05em',
    borderRadius: '3px',
    objectFit: 'cover',
    flexShrink: 0,
    display: 'block',
  },
  trailingSize: {
    marginInlineStart: '0.28em',
    fontSize: '0.84em',
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
});

export function sanitizeInlineAttachmentDisplayName(name: string, fallback = 'attachment'): string {
  const cleaned = name.replace(/[\r\n[\]\u2007]+/g, ' ').trim();
  return cleaned || fallback;
}

export function formatAttachmentMentionToken(name: string): string {
  return wrapPastedTextChipLabel(`[${sanitizeInlineAttachmentDisplayName(name)}]`);
}

export function truncateMiddleFileName(name: string, maxChars = 34): string {
  if (name.length <= maxChars) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
  const tailKeep = Math.min(Math.max(ext.length + 6, 8), Math.floor((maxChars - 1) / 2));
  const headKeep = Math.max(4, maxChars - 1 - tailKeep);
  return `${name.slice(0, headKeep)}…${name.slice(name.length - tailKeep)}`;
}

export function buildComposerAttachmentMentionItems(
  images: ReadonlyArray<{
    id: string;
    name: string;
    previewUrl?: string;
    sizeLabel?: string;
    source?: ComposerAttachmentAddSource;
  }>,
  files: ReadonlyArray<{
    id: string;
    name: string;
    sizeLabel?: string;
    source?: ComposerAttachmentAddSource;
  }>
): ComposerAttachmentMentionItem[] {
  const items: ComposerAttachmentMentionItem[] = [];
  for (const image of images) {
    const attachmentIndex = items.length;
    items.push({
      id: image.id,
      kind: 'image',
      name: image.name || `image-${attachmentIndex + 1}.png`,
      sizeLabel: image.sizeLabel,
      previewUrl: image.previewUrl,
      ordinal: attachmentIndex + 1,
      attachmentIndex,
      source: image.source,
    });
  }
  for (const file of files) {
    const attachmentIndex = items.length;
    items.push({
      id: file.id,
      kind: 'file',
      name: file.name || `file-${attachmentIndex + 1}`,
      sizeLabel: file.sizeLabel,
      ordinal: attachmentIndex + 1,
      attachmentIndex,
      source: file.source,
    });
  }
  return items;
}

export function resolveAttachmentChipTrailingLabel(
  item: Pick<ComposerAttachmentMentionItem, 'name' | 'sizeLabel' | 'ordinal'>,
  allItems: ReadonlyArray<Pick<ComposerAttachmentMentionItem, 'name' | 'sizeLabel'>>,
  chipDetail: ComposerInlineAttachmentChipDetail
): string | undefined {
  if (chipDetail === 'minimal') return undefined;
  const size = item.sizeLabel?.trim() || undefined;
  if (chipDetail === 'full') return size;

  const sameNamed = allItems.filter((candidate) => candidate.name === item.name);
  if (sameNamed.length <= 1) return undefined;
  if (size) {
    const sameSizeCount = sameNamed.filter(
      (candidate) => (candidate.sizeLabel?.trim() || undefined) === size
    ).length;
    return sameSizeCount <= 1 ? size : `${size} #${item.ordinal}`;
  }
  return `#${item.ordinal}`;
}

export function renderAttachmentMentionIcon(
  item: Pick<ComposerAttachmentMentionItem, 'kind' | 'name' | 'previewUrl'> | undefined,
  fallbackName: string
): React.ReactNode {
  if (!item || item.kind === 'image') {
    if (item?.previewUrl) {
      return <img src={item.previewUrl} alt="" draggable={false} {...stylex.props(styles.thumb)} />;
    }
    return <ImageIcon className={MENTION_ICON_CLASS_NAME} aria-hidden="true" />;
  }
  return (
    <MonochromeFileIcon filePath={item.name || fallbackName} className={MENTION_ICON_CLASS_NAME} />
  );
}

export function buildAttachmentMentionChip(
  item: ComposerAttachmentMentionItem | undefined,
  allItems: readonly ComposerAttachmentMentionItem[],
  text: string,
  chipDetail: ComposerInlineAttachmentChipDetail
): MentionChip {
  const padded = text.startsWith('\u2007');
  const rawName = item?.name ?? text.replace(/^\u2007?\[/, '').replace(/\]\u2007?$/, '');
  const trailingText = item
    ? resolveAttachmentChipTrailingLabel(item, allItems, chipDetail)
    : undefined;
  return {
    icon: renderAttachmentMentionIcon(item, rawName),
    label: truncateMiddleFileName(rawName),
    trailing: trailingText ? (
      <span {...stylex.props(styles.trailingSize)}>{trailingText}</span>
    ) : undefined,
    className: MENTION_CHIP_CLASS_NAME,
    textPrefixLength: padded ? 2 : 1,
    textSuffixLength: padded ? 2 : 1,
  };
}

export function buildAttachmentMentionInsertRequests(
  items: ReadonlyArray<Pick<ComposerAttachmentMentionItem, 'id' | 'name'>>,
  options?: { at?: number; replaceEnd?: number }
): MentionInsertRequest[] {
  return items.map((item, index) => ({
    text: formatAttachmentMentionToken(item.name),
    value: item.id,
    kind: 'attachment',
    ...(index === 0 && options?.at !== undefined
      ? { at: options.at, replaceEnd: options.replaceEnd ?? options.at }
      : {}),
    separate: true,
    suffix: ' ',
  }));
}

export function writeComposerAttachmentDragData(
  dataTransfer: DataTransfer | null | undefined,
  attachmentId: string
): void {
  if (!dataTransfer) return;
  dataTransfer.effectAllowed = 'copy';
  dataTransfer.setData(COMPOSER_ATTACHMENT_DRAG_MIME, attachmentId);
}

export function hasComposerAttachmentDragData(
  dataTransfer: DataTransfer | null | undefined
): boolean {
  return Boolean(
    dataTransfer && Array.from(dataTransfer.types ?? []).includes(COMPOSER_ATTACHMENT_DRAG_MIME)
  );
}

export function readComposerAttachmentDragData(
  dataTransfer: DataTransfer | null | undefined
): string | null {
  if (!dataTransfer) return null;
  const id = dataTransfer.getData(COMPOSER_ATTACHMENT_DRAG_MIME).trim();
  return id || null;
}

/**
 * Compute descending `[start, end)` cut spans to remove every inline
 * `attachment` range targeting `attachmentId` and collapse adjacent spacing.
 */
export function getAttachmentMentionRemovalSpans<
  M extends { start: number; end: number; value: string; kind?: string },
>({
  text,
  mentions,
  attachmentId,
}: {
  text: string;
  mentions: readonly M[];
  attachmentId: string;
}): Array<{ start: number; end: number }> {
  const targets = mentions
    .filter((mention) => mention.kind === 'attachment' && mention.value === attachmentId)
    .sort((a, b) => a.start - b.start);
  if (targets.length === 0) return [];

  let liveRemaining = mentions
    .filter((mention) => !(mention.kind === 'attachment' && mention.value === attachmentId))
    .map((mention) => ({ start: mention.start, end: mention.end }));
  const cuts: Array<{ start: number; end: number }> = [];
  let nextText = text;

  for (let i = targets.length - 1; i >= 0; i -= 1) {
    const target = targets[i]!;
    let cutStart = Math.max(0, Math.min(target.start, nextText.length));
    let cutEnd = Math.max(cutStart, Math.min(target.end, nextText.length));
    const charBefore = cutStart > 0 ? nextText[cutStart - 1] : '';
    const charAfter = cutEnd < nextText.length ? nextText[cutEnd] : '';
    if (
      charAfter === ' ' &&
      (cutStart === 0 || charBefore === ' ' || charBefore === '\n') &&
      !liveRemaining.some((m) => m.start === cutEnd)
    ) {
      cutEnd += 1;
    } else if (
      charBefore === ' ' &&
      (cutEnd === nextText.length || charAfter === '\n') &&
      !liveRemaining.some((m) => m.end === cutStart)
    ) {
      cutStart -= 1;
    }
    cuts.push({ start: cutStart, end: cutEnd });
    const removedLength = cutEnd - cutStart;
    nextText = `${nextText.slice(0, cutStart)}${nextText.slice(cutEnd)}`;
    liveRemaining = liveRemaining.flatMap((m) => {
      if (m.end <= cutStart) return [m];
      if (m.start >= cutEnd)
        return [{ start: m.start - removedLength, end: m.end - removedLength }];
      return [];
    });
  }

  return cuts;
}

/**
 * Remove every inline `attachment` range targeting `attachmentId` from a draft,
 * collapsing adjacent space left by the deleted chip and shifting remaining ranges.
 */
export function removeAttachmentMentionsFromDraft<
  M extends { start: number; end: number; value: string; kind?: string },
>({
  text,
  mentions,
  attachmentId,
}: {
  text: string;
  mentions: readonly M[];
  attachmentId: string;
}): { text: string; mentions: M[]; changed: boolean } {
  const cuts = getAttachmentMentionRemovalSpans({ text, mentions, attachmentId });
  if (cuts.length === 0) {
    return { text, mentions: [...mentions], changed: false };
  }

  let nextText = text;
  let nextMentions = mentions.filter(
    (mention) => !(mention.kind === 'attachment' && mention.value === attachmentId)
  );

  for (const { start: cutStart, end: cutEnd } of cuts) {
    const removedLength = cutEnd - cutStart;
    nextText = `${nextText.slice(0, cutStart)}${nextText.slice(cutEnd)}`;
    nextMentions = nextMentions.flatMap((mention) => {
      if (mention.end <= cutStart) return [mention];
      if (mention.start >= cutEnd) {
        return [
          {
            ...mention,
            start: mention.start - removedLength,
            end: mention.end - removedLength,
          },
        ];
      }
      return [];
    });
  }

  return { text: nextText, mentions: nextMentions, changed: nextText !== text };
}

/**
 * True when the composer text holds only inline attachment chips and whitespace
 * (no user-typed words or other mention kinds), so Send collapses to an
 * attachment-only message without an empty/chip-only text bubble.
 */
export function isPureAttachmentMentionDraft(
  text: string,
  mentions: ReadonlyArray<{ start: number; end: number; kind?: string }>
): boolean {
  if (text.trim().length === 0) return true;
  if (mentions.some((mention) => mention.kind && mention.kind !== 'attachment')) {
    return false;
  }
  const attachmentRanges = mentions
    .filter(
      (mention) =>
        mention.kind === 'attachment' &&
        mention.start >= 0 &&
        mention.end > mention.start &&
        mention.end <= text.length
    )
    .sort((a, b) => a.start - b.start);
  if (attachmentRanges.length === 0) return false;

  let cursor = 0;
  let prose = '';
  for (const range of attachmentRanges) {
    if (range.start < cursor) continue;
    prose += text.slice(cursor, range.start);
    cursor = range.end;
  }
  prose += text.slice(cursor);
  return prose.trim().length === 0;
}

export function buildAttachmentMentionRewrites(
  text: string,
  mentions: readonly Mention[],
  attachmentItems: readonly ComposerAttachmentMentionItem[]
): TextRewrite[] {
  if (mentions.length === 0) return [];
  const byId = new Map(attachmentItems.map((item) => [item.id, item]));
  const nameCounts = new Map<string, number>();
  for (const item of attachmentItems) {
    nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);
  }

  const rewrites: TextRewrite[] = [];
  for (const mention of mentions) {
    if (mention.kind !== 'attachment') continue;
    if (mention.start < 0 || mention.end <= mention.start || mention.end > text.length) continue;
    const item = byId.get(mention.value);
    if (!item) {
      const rawSlice = text.slice(mention.start, mention.end);
      const fallbackName = sanitizeInlineAttachmentDisplayName(
        rawSlice.replace(/^\u2007?\[/, '').replace(/\]\u2007?$/, '')
      );
      rewrites.push({
        start: mention.start,
        end: mention.end,
        replacement: `[${fallbackName}]`,
      });
      continue;
    }
    const isDuplicateName = (nameCounts.get(item.name) ?? 0) > 1;
    const replacement = formatInlineAttachmentPromptReference({
      kind: item.kind,
      ordinal: item.ordinal,
      fileName: item.name,
      sizeLabel: isDuplicateName ? item.sizeLabel : undefined,
    });
    rewrites.push({
      start: mention.start,
      end: mention.end,
      replacement,
      span: {
        kind: 'attachment',
        label: item.name,
        target: String(item.attachmentIndex),
      },
    });
  }
  return rewrites;
}

export function selectAttachmentMentionCandidates({
  items,
  referencedIds,
  term,
  limit,
}: {
  items: readonly ComposerAttachmentMentionItem[];
  referencedIds: ReadonlySet<string>;
  term: string;
  limit?: number;
}): Array<{ item: ComposerAttachmentMentionItem; referenced: boolean; score: number }> {
  const query = term.trim();
  const normalizedNumberQuery = query.startsWith('#') ? query.slice(1) : query;
  const scored: Array<{ item: ComposerAttachmentMentionItem; referenced: boolean; score: number }> =
    [];

  for (const item of items) {
    const referenced = referencedIds.has(item.id);
    if (!query) {
      scored.push({ item, referenced, score: 0 });
      continue;
    }
    const nameScore = scoreMentionMatch(query, item.name);
    const ordinalMatch =
      normalizedNumberQuery.length > 0 && String(item.ordinal) === normalizedNumberQuery
        ? 100
        : null;
    const bestScore =
      nameScore !== null && ordinalMatch !== null
        ? Math.max(nameScore, ordinalMatch)
        : (nameScore ?? ordinalMatch);
    if (bestScore !== null) {
      scored.push({ item, referenced, score: bestScore });
    }
  }

  scored.sort((left, right) => {
    if (!query) {
      return (
        Number(left.referenced) - Number(right.referenced) || left.item.ordinal - right.item.ordinal
      );
    }
    return (
      right.score - left.score ||
      Number(left.referenced) - Number(right.referenced) ||
      left.item.ordinal - right.item.ordinal
    );
  });

  return limit !== undefined ? scored.slice(0, limit) : scored;
}

/**
 * Reconstruct composer text and `PersistedMentionRange`s from a turn's stored
 * `attachment` spans when entering Edit & Resend or Queued Message Edit.
 */
export function reconstructComposerDraftFromAttachmentSpans({
  text,
  spans,
  attachments,
}: {
  text: string;
  spans: readonly MessageTextSpan[] | undefined;
  attachments: ReadonlyArray<{ id: string; name: string }>;
}): {
  text: string;
  attachmentMentions: PersistedMentionRange[];
  remainingSpans: MessageTextSpan[] | undefined;
} {
  if (!spans?.length || attachments.length === 0) {
    return { text, attachmentMentions: [], remainingSpans: spans ? [...spans] : undefined };
  }

  const ordered = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '';
  let cursor = 0;
  const attachmentMentions: PersistedMentionRange[] = [];
  const remaining: MessageTextSpan[] = [];

  for (const span of ordered) {
    if (span.start < cursor || span.end > text.length || span.end <= span.start) continue;
    out += text.slice(cursor, span.start);
    if (span.kind === 'attachment') {
      const idx = parseInlineAttachmentSpanIndex(span.target);
      const targetAttachment = idx !== null ? attachments[idx] : undefined;
      if (targetAttachment) {
        const token = formatAttachmentMentionToken(targetAttachment.name || span.label);
        const start = out.length;
        out += token;
        attachmentMentions.push({
          start,
          end: start + token.length,
          value: targetAttachment.id,
          kind: 'attachment',
        });
        cursor = span.end;
        continue;
      }
    }
    const start = out.length;
    const slice = text.slice(span.start, span.end);
    out += slice;
    remaining.push({ ...span, start, end: start + slice.length });
    cursor = span.end;
  }

  out += text.slice(cursor);
  return {
    text: out,
    attachmentMentions,
    remainingSpans: remaining.length > 0 ? remaining : undefined,
  };
}
