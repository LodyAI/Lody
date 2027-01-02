import * as React from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import { Quote, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  parseInlineAttachmentSpanIndex,
  readMessageQuote,
  sanitizeMessageTextSpans,
  type MessageTextSpan,
  type SessionId,
} from '@lody/shared';
import type { ComposerInlineAttachmentChipDetail } from '@lody/plugin-sdk/client';
import { buildSessionLink } from '@lody/shared/session-link';
import { cn } from '@lody/views/lib/cn';
import { useIsMobile } from '@/hooks/use-mobile';
import { Dialog } from '@/ui/dialog';
import { Drawer } from '@lody/ui/drawer';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import {
  useQuoteNavigation,
  useQuoteSourceNavigator,
} from '@/components/ai-gui/quote-source-context';
import { useSessionLinkNavigator } from '@/components/ai-gui/session-link-context';
import { SessionReadonlyContext } from '@/components/ai-gui/session-readonly-context';
import {
  resolveAttachmentChipTrailingLabel,
  truncateMiddleFileName,
} from '@/components/mentions/mention-attachment-source';
import {
  entityReferenceChipStyles,
  getMentionKindIcon,
  isEntityReferenceSpanKind,
  MENTION_CHIP_CLASS_NAME,
  MENTION_ICON_CLASS_NAME,
  MENTION_NEUTRAL_CHIP_CLASS_NAME,
} from '@/components/mentions/mention-chips';
import { MARKDOWN_DOM } from '@/components/ai-gui/markdown-selection-copy';
import { parseGitHubReferenceUrl } from '@/components/ai-gui/github-reference-link';
import { openExternalUrl } from '@/lib/native-browser';

export type MessageInlineAttachmentChipItem = {
  kind: 'image' | 'file';
  name: string;
  sizeLabel?: string;
  ordinal: number;
  icon?: React.ReactNode;
  onActivate?: () => void;
};

/**
 * Mention chips inside a sent message.
 *
 * The composer's chips are painted over a live textarea and may not change the
 * advance width of a single character. These are not: a transcript bubble is
 * static text, so a chip here is ordinary inline text with a real glyph gutter,
 * free to wrap across lines like the prose it sits in. Only the layout is local
 * — the glyph and the colour come from `mention-chips.tsx`, which is what makes
 * `@src/a.ts` look like the same object before and after it is sent.
 *
 * The text these span is the *rewritten* text the agent received. A skill
 * mention is sitting in there as `use /x [Skill Path](...)`, a pasted blob as
 * its full four thousand characters. The chip covers that region and shows the
 * span's `label` — what the user actually typed — instead.
 */

/**
 * No background here either, matching the composer: a mention is coloured text
 * with an icon. Horizontal padding goes with it — without a fill there is
 * nothing to pad, so the glyph carries its own gutter (`mr-1`) instead.
 *
 * The chip is ordinary INLINE content, not an `inline-flex` box. An inline-flex
 * box is atomic: it can never break, so
 * `@packages/components/scripts/generate-chat-workspace-geometry-report.mjs`
 * had to fit on one line — it stretched the bubble out to its width cap and
 * then, once even that was not enough, ate its own tail under `truncate`,
 * hiding the file NAME, which is the most informative part of a path. As inline
 * content the label wraps exactly like the prose around it: the bubble stays as
 * wide as the message needs and the whole path stays readable.
 *
 * `[overflow-wrap:anywhere]` is what makes it break. It is the bubble's rule
 * too, restated here rather than inherited, because it is the reason this chip
 * may be inline at all: normal wrapping finds no opportunity inside a path, so
 * without it an inline chip would overflow the bubble rather than wrap.
 * `anywhere` still prefers the ordinary break points (after a `/` or a `-`), so
 * a path breaks on a segment boundary whenever one fits.
 */

/**
 * The label supplies the button's baseline, matching the surrounding prose.
 * The icon opts out of baseline participation and stays vertically centered.
 * Keep the short line-height so collapsed messages retain their line boxes.
 */
const styles = stylex.create({
  chip: { overflowWrap: 'anywhere' },
  inlineIcon: {
    marginRight: 'calc(var(--spacing) * 1)',
    display: 'inline-block',
    verticalAlign: 'middle',
  },
  mark: { fontSize: '1.05em', lineHeight: 1 },
  toggle: { cursor: 'pointer', textDecorationLine: { default: null, ':hover': 'underline' } },
  interactive: { cursor: 'pointer', textDecorationLine: { default: null, ':hover': 'underline' } },
  label: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  head: { whiteSpace: 'nowrap' },
  pasteButton: {
    display: 'inline-flex',
    maxWidth: '100%',
    alignItems: 'baseline',
    verticalAlign: 'baseline',
    gap: space[1],
    lineHeight: 1.15,
  },
  pasteIcon: {
    display: 'inline-flex',
    alignSelf: 'center',
  },
  attachmentTrailing: {
    marginLeft: 'calc(var(--spacing) * 1)',
    fontSize: textScale.captionSize,
    fontWeight: 400,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  snapshot: { whiteSpace: 'pre-wrap' },
  fallbackTitle: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: textScale.headlineSize,
    lineHeight: textScale.headlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
  fallbackGlyph: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  fallbackCloseGlyph: {
    width: '16px',
    height: '16px',
  },
  fallbackHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
  },
  fallbackQuoteBlock: {
    display: 'flex',
    alignItems: 'stretch',
    gap: space[3],
    maxHeight: '60vh',
    overflowY: 'auto',
    paddingRight: space[1],
  },
  fallbackQuoteBar: {
    width: '3px',
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.tertiaryLabel,
  },
  fallbackQuoteBody: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
  },
  fallbackDrawerContent: {
    padding: space[4],
    gap: space[3],
  },
});

/**
 * Inline content has no flex `gap` to separate the glyph from the label and no
 * `items-center` to align it, so the glyph brings both itself. `inline-block`
 * is not cosmetic: the file/folder glyphs are empty `<span>`s painting a mask,
 * and width/height do not apply to a non-replaced inline box — left inline they
 * collapse to nothing.
 */

/** Keep the icon's unbreakable prefix on Unicode grapheme boundaries. */
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * How much of the label is tied to the glyph.
 *
 * An inline-block is an atomic inline, and every engine offers a line break
 * beside one whatever the surrounding text says — a WORD JOINER between them
 * does not hold. So a label too long for the rest of the line broke at that
 * boundary and left the glyph stranded at the end of the previous line, where
 * it reads as belonging to the words before it rather than to the path below.
 *
 * Binding the glyph to the first few characters with `white-space: nowrap`
 * moves that break: the group either fits, and the label goes on breaking
 * wherever it needs to, or it does not, and the whole chip starts the next line
 * intact. Four characters is enough to look like the beginning of a mention and
 * short enough that it cannot be what stops the bubble from getting narrow.
 */
const CHIP_UNBREAKABLE_HEAD_CHARS = 4;

function formatChipDisplayLabel(kind: MessageTextSpan['kind'], label: string): string {
  if (kind === 'attachment') {
    return truncateMiddleFileName(label.replace(/^\u2007?\[(.*)\]\u2007?$/, '$1'));
  }
  if (kind !== 'pasted_text' && kind !== 'message_quote') return label;
  return label.replace(/^\u2007?\[(.*)\]\u2007?$/, '$1');
}

/**
 * Spans arrive unvalidated: a corrupt `target` is any string, while activation
 * goes through `buildSessionLink`, which throws on a non-identifier. Resolve
 * once here so a bad stored span renders an ordinary chip instead of a link
 * affordance whose click throws.
 */
function navigableSessionId(target: string | undefined): SessionId | undefined {
  if (!target) return undefined;
  try {
    buildSessionLink({ sessionId: target });
  } catch {
    return undefined;
  }
  return target as SessionId;
}

function MessageTextChip({
  span,
  label,
  customIcon,
  trailing,
  readonly,
  onToggle,
  onActivate,
}: {
  span: MessageTextSpan;
  /** Resolved by the parent so a chip costs no i18n subscription of its own. */
  label: string;
  customIcon?: React.ReactNode;
  trailing?: React.ReactNode;
  readonly?: boolean;
  /** Pasted text expands in place; quotes jump to origin or open a snapshot dialog. */
  onToggle?: () => void;
  /** Session mentions navigate; inline attachments open their preview; GitHub links open externally. */
  onActivate?: () => void;
}) {
  const isEntityRef = isEntityReferenceSpanKind(span.kind);
  const isBoxed = isEntityRef || Boolean(onToggle);
  const isInteractive = Boolean(onToggle || onActivate);
  const displayLabel = formatChipDisplayLabel(span.kind, label);
  const chipProps = isEntityRef
    ? stylex.props(
        entityReferenceChipStyles.chip,
        isInteractive && entityReferenceChipStyles.interactive
      )
    : stylex.props(
        !isBoxed && styles.chip,
        onToggle && styles.toggle,
        isBoxed && styles.pasteButton
      );
  const className = isEntityRef
    ? cn(MARKDOWN_DOM.referenceChipClass, chipProps.className)
    : cn(
        chipProps.className,
        span.kind === 'pasted_text' ? MENTION_NEUTRAL_CHIP_CLASS_NAME : MENTION_CHIP_CLASS_NAME,
        isInteractive && stylex.props(styles.interactive).className
      );
  // A frozen mark (an Agent Role's emoji) or resolved attachment thumbnail stands
  // in for the kind's icon, so the bubble shows the same thing the composer did.
  const icon = customIcon ? (
    <span
      aria-hidden="true"
      className={
        isEntityRef
          ? stylex.props(styles.pasteIcon).className
          : stylex.props(!isBoxed && styles.inlineIcon).className
      }
    >
      {customIcon}
    </span>
  ) : span.mark ? (
    <span
      aria-hidden="true"
      className={stylex.props(styles.mark, !isBoxed && styles.inlineIcon).className}
    >
      {span.mark}
    </span>
  ) : (
    getMentionKindIcon(span.kind, {
      path: span.kind === 'attachment' ? label : span.target,
      className: isEntityRef
        ? stylex.props(entityReferenceChipStyles.icon).className
        : cn(MENTION_ICON_CLASS_NAME, stylex.props(!isBoxed && styles.inlineIcon).className),
    })
  );
  // Split by grapheme rather than code point so a surrogate pair, combining
  // mark, variation selector, or ZWJ sequence cannot be cut in half.
  const labelChars = Array.from(GRAPHEME_SEGMENTER.segment(displayLabel), ({ segment }) => segment);
  const head = labelChars.slice(0, CHIP_UNBREAKABLE_HEAD_CHARS).join('');
  const tail = labelChars.slice(CHIP_UNBREAKABLE_HEAD_CHARS).join('');
  // Truncation belongs to the boxed form alone: a wrapping label has nowhere to
  // overflow to, and clipping it would put back the lost tail this chip exists
  // to keep.
  const content = isEntityRef ? (
    <>
      {icon}
      <span {...stylex.props(entityReferenceChipStyles.label)}>{displayLabel}</span>
      {trailing}
    </>
  ) : isBoxed ? (
    <>
      <span {...stylex.props(styles.pasteIcon)}>{icon}</span>
      <span {...stylex.props(styles.label)}>{displayLabel}</span>
      {trailing}
    </>
  ) : (
    <>
      <span {...stylex.props(styles.head)}>
        {icon}
        {head}
      </span>
      {tail}
      {trailing}
    </>
  );

  if (onToggle) {
    return (
      <button
        type="button"
        {...chipProps}
        data-message-quote-chip={span.kind === 'message_quote' ? '' : undefined}
        data-share-mention-kind={readonly ? span.kind : undefined}
        className={className}
        onClick={onToggle}
      >
        {content}
      </button>
    );
  }
  if (onActivate) {
    return (
      <span
        role="link"
        tabIndex={0}
        data-session-link={span.kind === 'session' ? span.target : undefined}
        data-inline-attachment-index={span.kind === 'attachment' ? span.target : undefined}
        data-share-mention-kind={readonly ? span.kind : undefined}
        className={className}
        onClick={onActivate}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            onActivate();
          }
        }}
      >
        {content}
      </span>
    );
  }
  return (
    <span
      data-inline-attachment-index={span.kind === 'attachment' ? span.target : undefined}
      data-share-mention-kind={readonly ? span.kind : undefined}
      className={className}
    >
      {content}
    </span>
  );
}

/**
 * Splits `text` on its spans and renders each span as a chip.
 *
 * Spans are re-sanitized against the exact string being rendered rather than
 * trusted from the caller, because that string may be a truncated slice — a
 * chip straddling the cut has nothing coherent to render and is dropped until
 * the bubble is expanded.
 */
export function MessageTextWithChips({
  text,
  spans,
  inlineAttachments,
  inlineAttachmentChipDetail = 'smart',
  messageId,
}: {
  text: string;
  spans: readonly MessageTextSpan[] | undefined;
  inlineAttachments?: readonly MessageInlineAttachmentChipItem[];
  inlineAttachmentChipDetail?: ComposerInlineAttachmentChipDetail;
  messageId?: string;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  // Session mention chips navigate through the same deep-link dispatch as
  // Markdown session links; absent the provider (share pages, settings,
  // read-only views) they keep their ordinary chip presentation.
  const navigateSession = useSessionLinkNavigator();
  const navigateToQuote = useQuoteNavigation(useQuoteSourceNavigator());
  const readonly = React.useContext(SessionReadonlyContext);
  const resolved = React.useMemo(() => sanitizeMessageTextSpans(text, spans), [spans, text]);
  const [expanded, setExpanded] = React.useState<ReadonlySet<number>>(() => new Set());
  const attachmentCandidateSummary = React.useMemo(
    () =>
      inlineAttachments?.map((item, idx) => ({
        id: String(idx),
        kind: item.kind,
        name: item.name,
        sizeLabel: item.sizeLabel,
        ordinal: item.ordinal,
        attachmentIndex: idx,
      })),
    [inlineAttachments]
  );
  const [fallbackQuote, setFallbackQuote] = React.useState<string | null>(null);
  const handleQuoteActivate = (snapshot: string) =>
    navigateToQuote({ snapshot, fromMessageId: messageId }, () => setFallbackQuote(snapshot));

  if (!resolved) return <>{text}</>;

  const nodes: React.ReactNode[] = [];
  let copiedTo = 0;

  for (const span of resolved) {
    if (span.start > copiedTo) {
      nodes.push(
        <React.Fragment key={`t-${copiedTo}`}>{text.slice(copiedTo, span.start)}</React.Fragment>
      );
    }

    const isQuote = span.kind === 'message_quote';
    const isPasted = span.kind === 'pasted_text';
    const isExpanded = isPasted && expanded.has(span.start);
    const start = span.start;
    const quoteSnapshot = isQuote
      ? readMessageQuote(text.slice(span.start, span.end), span.quoteVersion)
      : undefined;
    const sessionId =
      !readonly && navigateSession && span.kind === 'session'
        ? navigableSessionId(span.target)
        : undefined;
    const githubUrl =
      !readonly &&
      (span.kind === 'issue' || span.kind === 'pr') &&
      span.target &&
      parseGitHubReferenceUrl(span.target)
        ? span.target
        : undefined;
    const attachmentIdx =
      span.kind === 'attachment' ? parseInlineAttachmentSpanIndex(span.target) : null;
    const attachmentItem =
      attachmentIdx !== null && inlineAttachments ? inlineAttachments[attachmentIdx] : undefined;
    const attachmentSummaryItem =
      attachmentIdx !== null && attachmentCandidateSummary
        ? attachmentCandidateSummary[attachmentIdx]
        : undefined;
    const attachmentTrailingText =
      span.kind === 'attachment' && attachmentSummaryItem && attachmentCandidateSummary
        ? resolveAttachmentChipTrailingLabel(
            attachmentSummaryItem,
            attachmentCandidateSummary,
            inlineAttachmentChipDetail
          )
        : undefined;
    nodes.push(
      <React.Fragment key={`s-${start}`}>
        <MessageTextChip
          span={span}
          readonly={Boolean(readonly)}
          customIcon={attachmentItem?.icon}
          trailing={
            attachmentTrailingText ? (
              <span {...stylex.props(styles.attachmentTrailing)}>{attachmentTrailingText}</span>
            ) : undefined
          }
          onActivate={
            sessionId && navigateSession
              ? () => navigateSession({ sessionId })
              : githubUrl
                ? () => {
                    void openExternalUrl(githubUrl);
                  }
                : !readonly && attachmentItem?.onActivate
                  ? attachmentItem.onActivate
                  : undefined
          }
          label={
            isExpanded
              ? t('sessions.messageChip.collapsePastedText', 'Collapse pasted text')
              : (attachmentItem?.name ?? span.label)
          }
          onToggle={
            isQuote && quoteSnapshot !== undefined
              ? () => handleQuoteActivate(quoteSnapshot)
              : isPasted
                ? () =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(start)) next.delete(start);
                      else next.add(start);
                      return next;
                    })
                : undefined
          }
        />
        {isExpanded ? (
          <span {...stylex.props(styles.snapshot)}>{text.slice(span.start, span.end)}</span>
        ) : null}
      </React.Fragment>
    );

    copiedTo = span.end;
  }

  if (copiedTo < text.length) {
    nodes.push(<React.Fragment key="t-end">{text.slice(copiedTo)}</React.Fragment>);
  }

  const quoteTitle = t('composer.messageQuoteTitle', 'Quoted message');
  const closeLabel = t('common.close', 'Close');
  const fallbackBody =
    fallbackQuote !== null ? (
      <div
        data-quote-fallback-snapshot=""
        className={cn('input-scrollbar', stylex.props(styles.fallbackQuoteBlock).className)}
      >
        <div aria-hidden="true" {...stylex.props(styles.fallbackQuoteBar)} />
        <div {...stylex.props(styles.fallbackQuoteBody)}>
          <MarkdownRenderer text={fallbackQuote} size="default" isStreaming={false} flush />
        </div>
      </div>
    ) : null;

  return (
    <>
      {nodes}
      {fallbackQuote !== null ? (
        isMobile ? (
          <Drawer.Root
            side="bottom"
            open
            onOpenChange={(open) => {
              if (!open) setFallbackQuote(null);
            }}
          >
            <Drawer.Content side="bottom" closeButton={false} xstyle={styles.fallbackDrawerContent}>
              <div {...stylex.props(styles.fallbackHeader)}>
                <Drawer.Title className={stylex.props(styles.fallbackTitle).className}>
                  <Quote {...stylex.props(styles.fallbackGlyph)} aria-hidden="true" />
                  {quoteTitle}
                </Drawer.Title>
                <Drawer.Close
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="small"
                      icon
                      aria-label={closeLabel}
                    />
                  }
                >
                  <X {...stylex.props(styles.fallbackCloseGlyph)} />
                </Drawer.Close>
              </div>
              {fallbackBody}
            </Drawer.Content>
          </Drawer.Root>
        ) : (
          <Dialog.Root
            open
            onOpenChange={(open) => {
              if (!open) setFallbackQuote(null);
            }}
          >
            <Dialog.Content closeButton={false} width="40rem">
              <div {...stylex.props(styles.fallbackHeader)}>
                <Dialog.Title className={stylex.props(styles.fallbackTitle).className}>
                  <Quote {...stylex.props(styles.fallbackGlyph)} aria-hidden="true" />
                  {quoteTitle}
                </Dialog.Title>
                <Dialog.Close aria-label={closeLabel}>
                  <X {...stylex.props(styles.fallbackCloseGlyph)} />
                </Dialog.Close>
              </div>
              {fallbackBody}
            </Dialog.Content>
          </Dialog.Root>
        )
      ) : null}
    </>
  );
}
