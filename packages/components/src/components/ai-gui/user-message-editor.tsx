import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from '@/ui/dialog';
import {
  readPastedTextMentionMeta,
  toPastedTextMentionMeta,
  type PastedTextDraft,
} from '@/lib/pasted-text-draft';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Spinner } from '@lody/ui/spinner';

import { Button } from '@lody/ui/button';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import type { ConversationFontSize } from '@/atoms/settings';
import { conversationTextFontSizeStyle } from './conversation-font-size-classes';
import { CombinedMentionTextarea } from '@/components/mentions/combined-mention-textarea';
import {
  buildAttachmentMentionChip,
  type ComposerAttachmentMentionItem,
} from '@/components/mentions/mention-attachment-source';
import type { PersistedMentionRange } from '@/components/mentions/mention-persistence';
import { getComposerMentionChip } from '@/components/mentions/mention-chips';
import { useAtomValue } from 'jotai';
import { currentWorkspaceIdAtom } from '@/atoms';
import { useComposerInlineAttachmentsPolicy } from '../../plugins/composer-contributions';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { isMac } from '@/lib/commands/platform';
import type { Mention as MentionRange } from '@/ui/mention/index';
import type { MentionProjectSource } from '@/components/mentions/mention-project-file-source';
import type { SkillMentionAgent } from '@/components/mentions/mention-skill-source';
import {
  reanchorMessageTextSpansForTrim,
  type AcpCommandSummary,
  type MessageTextSpan,
} from '@lody/shared';
import { useMentionPromptExpansion } from '@/components/mentions/mention-expansion';
import {
  useSessionMentionSource,
  type UseSessionMentionSourceArgs,
} from '@/hooks/use-session-mention-source';
import { card } from '@lody/ui/card/card.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { themeSpace } from '../../style/theme-scale.stylex';
import {
  type ComposerInputElement,
  getComposerText,
  setComposerSelection,
} from '@/ui/mention/composer-input';

const styles = stylex.create({
  snapshot: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    maxHeight: '60vh',
    overflowY: 'auto',
  },
  card: {
    display: 'flex',
    width: '32rem',
    maxWidth: '100%',
    flexDirection: 'column',
    borderRadius: card.radius,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: card.background,
    cornerShape: corner.round,
    '--mention-chip-surface': card.background,
    '--mention-chip-overlay': 'none',
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2],
    boxShadow: {
      default: card.shadow,
      ':focus-within': `0 0 0 2px ${colors.accent}, ${card.shadow}`,
    },
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  input: {
    fontSize: textScale.bodySize,
    lineHeight: textScale.bodyLeading,
    fontWeight: 400,
    letterSpacing: 'normal',
  },
  inputSaving: { color: colors.secondaryLabel },
  actions: {
    marginTop: themeSpace[1.5],
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: themeSpace[1],
    containerType: 'inline-size',
  },
  shortcutHint: {
    marginInlineEnd: 'auto',
    display: {
      default: 'inline-flex',
      '@media (pointer: coarse)': 'none',
      '@container (max-width: 359px)': 'none',
    },
    alignItems: 'center',
    gap: themeSpace[1],
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.tertiaryLabel,
    userSelect: 'none',
    whiteSpace: 'nowrap',
  },
  shortcutKey: {
    fontFamily: 'inherit',
    fontSize: 'inherit',
    lineHeight: 'inherit',
    color: colors.secondaryLabel,
  },
});

/** Grows with the text instead of reserving a fixed empty block. */
const MAX_TEXTAREA_HEIGHT_PX = 320;

export type UserMessageEditorProps = {
  value: string;
  onChange: (value: string) => void;
  quoteDrafts?: PastedTextDraft[];
  onQuoteDraftsChange?: (drafts: PastedTextDraft[]) => void;
  onCancel: () => void;
  /** Receives trimmed, expanded text and its reanchored transcript spans. */
  onSave: (payload: {
    text: string;
    mentions: readonly MentionRange[];
    spans?: MessageTextSpan[];
  }) => void;
  isSaving: boolean;
  conversationFontSize: ConversationFontSize;
  /** Same source object the session composer resolves; wires `@` file/session/
   *  role/issue candidates into the editor. Undefined disables the tree. */
  mentionSource?: MentionProjectSource;
  /** Session data only; file resources are borrowed when this editor mounts. */
  sessionSource?: Omit<UseSessionMentionSourceArgs, 'enableCodeCollabProvider' | 'debugLabel'>;
  /** `/` command candidates for the agent that owns this session. */
  availableCommands?: AcpCommandSummary[];
  /** Selected provider, narrowing `$` to its skill directories. */
  skillAgent?: SkillMentionAgent;
  /** Excludes the session being edited from `@session` candidates. */
  currentSessionId?: string;
  attachmentItems?: readonly ComposerAttachmentMentionItem[];
  persistedMentions?: readonly PersistedMentionRange[];
};

/**
 * In-place editor that takes the last user bubble's spot when resending.
 *
 * The card owns the editor's focus edge. Inside it sits the same
 * `CombinedMentionTextarea` the composer uses, so `@`, `$` and `/` behave
 * identically to a fresh send. Mention expansion belongs to this mounted editor,
 * so a closed editor does not subscribe the conversation to mention catalogs.
 */
function UserMessageEditorContent({
  value,
  onChange,
  onCancel,
  onSave,
  isSaving,
  conversationFontSize,
  mentionSource,
  availableCommands,
  skillAgent,
  currentSessionId,
  quoteDrafts = [],
  onQuoteDraftsChange,
  attachmentItems,
  persistedMentions,
}: UserMessageEditorProps) {
  const { t } = useTranslation();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const inlineAttachmentsPolicy = useComposerInlineAttachmentsPolicy(workspaceId);
  const shortcutsEnabled = useWorkspaceFeature('shortcuts');
  const textareaRef = useRef<ComposerInputElement | null>(null);
  // Live ranges the before-send rewrite needs; they only leave the component
  // on save, alongside the text they were measured against.
  const mentionRangesRef = useRef<MentionRange[]>([]);
  const [preview, setPreview] = useState<PastedTextDraft | null>(null);
  const canSave = value.trim().length > 0 && !isSaving;
  const { expand: expandMentions } = useMentionPromptExpansion({
    source: mentionSource,
    skillAgent,
    promptValue: value,
    currentSessionId,
    botMentionScope: 'direct',
  });

  // Auto-size to the content: reset first so the box can also shrink when text
  // is deleted, then cap it and let the textarea scroll past the cap.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > MAX_TEXTAREA_HEIGHT_PX ? 'auto' : 'hidden';
  }, [value]);

  // Put the caret at the end rather than selecting everything, so the common
  // case (appending a clarification) needs no extra click.
  const focusAtEnd = useCallback((el: ComposerInputElement | null) => {
    textareaRef.current = el;
    if (!el) return;
    el.focus();
    // The editor registers its text once it has mounted on the element.
    requestAnimationFrame(() => {
      if (textareaRef.current !== el) return;
      const end = getComposerText(el).length;
      setComposerSelection(el, end, end);
    });
  }, []);

  const handleSave = useCallback(() => {
    if (!canSave) return;
    const expanded = expandMentions({
      text: value,
      mentions: mentionRangesRef.current,
      pastedTextDrafts: quoteDrafts,
      attachmentItems: inlineAttachmentsPolicy ? attachmentItems : undefined,
    });
    const text = expanded.text.trim();
    onSave({
      text,
      mentions: mentionRangesRef.current,
      spans: reanchorMessageTextSpansForTrim(expanded.text, text, expanded.spans),
    });
  }, [
    attachmentItems,
    canSave,
    expandMentions,
    inlineAttachmentsPolicy,
    onSave,
    quoteDrafts,
    value,
  ]);

  return (
    <div {...stylex.props(styles.card)} aria-busy={isSaving || undefined}>
      <CombinedMentionTextarea
        ref={focusAtEnd}
        // Bare textarea inside the editor card — the card is the well.
        appearance="bare"
        resize="none"
        value={value}
        onValueChange={onChange}
        rows={1}
        readOnly={isSaving}
        mentionSource={mentionSource}
        availableCommands={availableCommands}
        enablePromptShortcuts={shortcutsEnabled}
        skillAgent={skillAgent}
        currentSessionId={currentSessionId}
        botMentionScope="direct"
        mentionSurface="session_chat"
        // The editor lives mid-conversation, so the menu follows the caret and
        // flips above the line when there is no room below.
        // The <640px docked strip is built for a bottom composer above the
        // keyboard; with no bottom composer it would open clipped off-screen
        // above the editor, so mobile keeps the floating popover too.
        menuAnchor="caret"
        menuMobileDocked={false}
        onMentionRangesChange={(ranges) => {
          mentionRangesRef.current = ranges;
        }}
        persistedMentions={persistedMentions}
        attachmentMentionItems={inlineAttachmentsPolicy ? attachmentItems : undefined}
        pinAttachmentsOnRoot={inlineAttachmentsPolicy?.atMenuMode !== 'category-only'}
        getMentionChip={(range, text) => {
          if (range.kind === 'attachment' && inlineAttachmentsPolicy && attachmentItems) {
            return buildAttachmentMentionChip(
              attachmentItems.find((item) => item.id === range.value),
              attachmentItems,
              text,
              inlineAttachmentsPolicy.chipDetail
            );
          }
          const meta = readPastedTextMentionMeta(range.meta);
          const isQuote =
            meta?.kind === 'message_quote' || quoteDrafts.some((draft) => draft.id === range.value);
          return getComposerMentionChip(
            isQuote ? { ...range, kind: 'message_quote' } : range,
            text
          );
        }}
        externalMentions={quoteDrafts.map((draft) => ({
          start: draft.start,
          end: draft.end,
          value: draft.id,
          kind: 'pasted_text',
          meta: toPastedTextMentionMeta(draft),
        }))}
        onExternalMentionsChange={(ranges) =>
          onQuoteDraftsChange?.(
            ranges.flatMap((range) => {
              const meta = readPastedTextMentionMeta(range.meta);
              if (meta) {
                return [
                  {
                    id: range.value,
                    text: meta.text,
                    displayText: meta.displayText,
                    start: range.start,
                    end: range.end,
                    ...(meta.kind ? { kind: meta.kind } : {}),
                  } satisfies PastedTextDraft,
                ];
              }
              const draft = quoteDrafts.find((item) => item.id === range.value);
              return draft ? [{ ...draft, start: range.start, end: range.end }] : [];
            })
          )
        }
        onMentionClick={(range) => {
          const draft = quoteDrafts.find((item) => item.id === range.value);
          if (draft) {
            setPreview(draft);
            return;
          }
          const meta = readPastedTextMentionMeta(range.meta);
          if (meta) {
            setPreview({
              id: range.value,
              text: meta.text,
              displayText: meta.displayText,
              start: range.start,
              end: range.end,
              ...(meta.kind ? { kind: meta.kind } : {}),
            });
          }
        }}
        onKeyDown={(event) => {
          if (isImeComposingKeyboardEvent(event)) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            if (!isSaving) onCancel();
            return;
          }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            handleSave();
          }
        }}
        className="input-scrollbar"
        xstyle={[styles.input, isSaving && styles.inputSaving]}
        style={conversationTextFontSizeStyle(conversationFontSize)}
        aria-label={t('sessions.editMessage', 'Edit message')}
      />
      <Dialog.Root
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) setPreview(null);
        }}
      >
        <Dialog.Content>
          <Dialog.Title>{t('composer.messageQuoteTitle', 'Quoted message')}</Dialog.Title>
          <Dialog.Description>
            {t('composer.messageQuoteOriginal', 'Original quote')}
          </Dialog.Description>
          <div {...stylex.props(styles.snapshot)}>{preview?.text}</div>
        </Dialog.Content>
      </Dialog.Root>
      <div {...stylex.props(styles.actions)}>
        <span aria-hidden="true" {...stylex.props(styles.shortcutHint)}>
          <kbd {...stylex.props(styles.shortcutKey)}>Esc</kbd>
          <span>/</span>
          <kbd {...stylex.props(styles.shortcutKey)}>{isMac() ? '⌘↵' : 'Ctrl+↵'}</kbd>
        </span>
        <Button
          type="button"
          variant="ghost"
          size="small"
          shape="pill"
          disabled={isSaving}
          onClick={onCancel}
        >
          {t('common.cancel', 'Cancel')}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="small"
          shape="pill"
          disabled={!canSave}
          onClick={handleSave}
        >
          {isSaving ? <Spinner diameter="calc(var(--spacing) * 3.5)" /> : null}
          {t('sessions.send', 'Send')}
        </Button>
      </div>
    </div>
  );
}

export function UserMessageEditor(props: UserMessageEditorProps) {
  return props.sessionSource ? (
    <SessionUserMessageEditor {...props} sessionSource={props.sessionSource} />
  ) : (
    <UserMessageEditorContent {...props} />
  );
}

function SessionUserMessageEditor({
  sessionSource,
  ...props
}: UserMessageEditorProps & {
  sessionSource: NonNullable<UserMessageEditorProps['sessionSource']>;
}) {
  const mentionSource = useSessionMentionSource({
    ...sessionSource,
    enableCodeCollabProvider: true,
    debugLabel: 'session-edit:mention-provider',
  });
  return <UserMessageEditorContent {...props} mentionSource={mentionSource} />;
}
