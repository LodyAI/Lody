import * as stylex from '@stylexjs/stylex';
import type { BotActionSpec } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { ArrowUp, Clock } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import { BotDecisionOptionsList } from '@/components/bot/bot-action-bar';
import type { PendingBotDecisionItem } from '@/components/bot/bot-action-engine';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { measureTextareaScrollHeight } from '../../components/chat/textarea-measurement';

const NARROW = '@media (max-width: 599px), (max-height: 479px)';
const FIELD_FOCUS_RING = `inset 0 0 0 ${field.ringWidth} ${field.ring}`;
const COMPOSER_MAX_HEIGHT = 160;

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  body: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    paddingBlock: space[4],
    paddingInline: { default: space[6], [NARROW]: space[3] },
  },
  quoteBox: {
    boxSizing: 'border-box',
    flexShrink: 0,
    paddingInlineStart: space[3],
    borderInlineStartWidth: 2,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
    color: colors.label,
    minWidth: 0,
  },
  composerSection: {
    flexShrink: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingTop: space[3],
    paddingBottom: space[3],
    paddingInline: { default: space[6], [NARROW]: space[3] },
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  composerShell: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'flex-end',
    gap: space[2],
    width: '100%',
    minWidth: 0,
    paddingBlock: 4,
    paddingInlineStart: space[3],
    paddingInlineEnd: 4,
    borderRadius: radius.medium,
    cornerShape: corner.round,
    backgroundColor: field.background,
    boxShadow: {
      default: field.well,
      ':focus-within': FIELD_FOCUS_RING,
    },
    cursor: 'text',
    transitionProperty: 'box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  composerField: {
    flex: 1,
    minWidth: 0,
    minHeight: 28,
    maxHeight: COMPOSER_MAX_HEIGHT,
    paddingBlock: 4,
    paddingInline: 0,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 400,
    letterSpacing: 'normal',
  },
  footerBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minHeight: 24,
  },
  dismissButton: {
    marginInlineStart: -8,
    color: { default: colors.secondaryLabel, ':hover': colors.label },
  },
  footerHint: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  spinner: {
    width: 14,
    height: 14,
  },
});

/**
 * Inline detail view for a pending Bot decision inside the Global Inbox detail panel.
 */
export function ActiveBotDecisionDetailView({
  item,
  onSelectAction,
  onDismiss,
  onSubmitFeedback,
  onResolved,
  preserveDraftsByKey = false,
  prefill,
  children,
}: {
  item: PendingBotDecisionItem | null;
  onSelectAction?: (action: BotActionSpec) => Promise<void> | void;
  onDismiss?: () => Promise<void> | void;
  onSubmitFeedback?: (feedback: string) => Promise<boolean> | boolean;
  onResolved: () => void;
  preserveDraftsByKey?: boolean;
  prefill?: { readonly id: number; readonly text: string } | null;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [inFlightActionId, setInFlightActionId] = useState<string | null>(null);
  const [draftByKey, setDraftByKey] = useState<Record<string, string>>({});
  const itemKey = item?.key ?? null;
  const [prevItemKey, setPrevItemKey] = useState<string | null>(itemKey);
  if (prevItemKey !== itemKey) {
    setPrevItemKey(itemKey);
    if (!preserveDraftsByKey) {
      setDraftByKey({});
    }
  }
  const [isSubmittingReply, setIsSubmittingReply] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastPrefillIdRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!prefill || !itemKey || prefill.id === lastPrefillIdRef.current) return;
    lastPrefillIdRef.current = prefill.id;
    setDraftByKey((prev) => ({ ...prev, [itemKey]: prefill.text }));
    textareaRef.current?.focus();
  }, [itemKey, prefill]);

  const draft = itemKey ? (draftByKey[itemKey] ?? '') : '';

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = draft ? `${measureTextareaScrollHeight(el, getComputedStyle(el))}px` : '';
  }, [draft, itemKey]);

  const handleSelectAction = (action: BotActionSpec) => {
    if (!item || !onSelectAction) return;
    setInFlightActionId(action.id);
    Promise.resolve(onSelectAction(action))
      .then(() => {
        onResolved();
      })
      .catch((error: unknown) => {
        console.error('Failed to execute inbox bot action', error);
      })
      .finally(() => {
        if (mountedRef.current) {
          setInFlightActionId((prev) => (prev === action.id ? null : prev));
        }
      });
  };

  const handleDismiss = () => {
    if (!item || !onDismiss) return;
    setInFlightActionId('__dismiss__');
    Promise.resolve(onDismiss())
      .then(() => {
        onResolved();
      })
      .catch((error: unknown) => {
        console.error('Failed to dismiss inbox bot decision', error);
      })
      .finally(() => {
        if (mountedRef.current) {
          setInFlightActionId((prev) => (prev === '__dismiss__' ? null : prev));
        }
      });
  };

  const handleSubmit = async () => {
    if (!item || !onSubmitFeedback) return;
    const trimmed = draft.trim();
    if (!trimmed || isSubmittingReply) return;
    const submittedKey = item.key;
    setIsSubmittingReply(true);
    try {
      const ok = await onSubmitFeedback(trimmed);
      if (ok && mountedRef.current) {
        setDraftByKey((prev) => {
          const next = { ...prev };
          delete next[submittedKey];
          return next;
        });
        onResolved();
      }
    } finally {
      if (mountedRef.current) {
        setIsSubmittingReply(false);
      }
    }
  };

  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(styles.body)}>
        {item ? (
          <>
            <div {...stylex.props(styles.quoteBox)} data-coordinator-island-quote="">
              <MarkdownRenderer text={item.bubbleBody} size="sm" isStreaming={false} flush />
            </div>
            <BotDecisionOptionsList
              layout="list"
              actions={item.card.actions}
              inFlightId={inFlightActionId}
              onSelectAction={onSelectAction ? handleSelectAction : undefined}
            />
          </>
        ) : null}
        {children}
      </div>

      {item ? (
        <div {...stylex.props(styles.composerSection)}>
          <div onClick={() => textareaRef.current?.focus()} {...stylex.props(styles.composerShell)}>
            <Textarea
              ref={textareaRef}
              appearance="bare"
              resize="none"
              focusRing={false}
              rows={1}
              value={draft}
              disabled={isSubmittingReply || Boolean(inFlightActionId)}
              placeholder={t(
                'bot.needsYouIsland.inputPlaceholder',
                'None of these? Type your own reply to this message…'
              )}
              onChange={(event) => {
                const value = event.target.value;
                setDraftByKey((prev) => ({ ...prev, [item.key]: value }));
              }}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !isImeComposingKeyboardEvent(event)
                ) {
                  event.preventDefault();
                  void handleSubmit();
                }
              }}
              xstyle={styles.composerField}
            />
            <Button
              icon
              size="small"
              shape="pill"
              variant="primary"
              disabled={!draft.trim() || isSubmittingReply || Boolean(inFlightActionId)}
              onClick={(event) => {
                event.stopPropagation();
                void handleSubmit();
              }}
              title={t('bot.needsYouIsland.sendReply', 'Send reply')}
              aria-label={t('bot.needsYouIsland.sendReply', 'Send reply')}
            >
              {isSubmittingReply ? (
                <Spinner label={null} {...stylex.props(styles.spinner)} />
              ) : (
                <ArrowUp size={14} aria-hidden="true" />
              )}
            </Button>
          </div>
          <div {...stylex.props(styles.footerBar)}>
            {onDismiss ? (
              <Button
                size="small"
                variant="ghost"
                disabled={Boolean(inFlightActionId) || isSubmittingReply}
                data-coordinator-card-dismiss=""
                onClick={(event) => {
                  event.stopPropagation();
                  handleDismiss();
                }}
                xstyle={styles.dismissButton}
              >
                <Clock size={13} aria-hidden="true" />
                {t('bot.card.skipForNow', 'Not now')}
              </Button>
            ) : (
              <span />
            )}
            <span {...stylex.props(styles.footerHint)}>
              {t('bot.needsYouIsland.enterToSend', 'Enter to send')}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
