import * as stylex from '@stylexjs/stylex';
import {
  getSessionRoomId,
  toAskUserQuestionMeta,
  type BotQuestionAnswerValue,
  type BotQuestionDoc,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, ChevronLeft, ChevronRight, MessageSquare, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { AskUserQuestionCard } from '@/components/sessions/ask-user-question-card';
import { sendBotQuestionAction } from '@/lib/bot-question-client';

const MONO_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

const styles = stylex.create({
  tray: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    paddingBlock: 6,
    paddingInline: 8,
  },
  header: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  headerCopy: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  },
  questionText: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  questionMeta: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  controls: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  pager: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    marginInlineEnd: 2,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  iconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.35,
      cursor: 'default',
    },
  },
  skipBtn: {
    height: 24,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.45,
      cursor: 'default',
    },
  },
  options: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
  },
  option: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    width: '100%',
    boxSizing: 'border-box',
    paddingBlock: 5,
    paddingInline: 8,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 10,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.elevatedBackground,
      ':hover': colors.hoverFill,
    },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color, border-color',
    transitionDuration: '120ms',
    ':disabled': {
      opacity: 0.55,
      cursor: 'default',
    },
  },
  optionActive: {
    borderColor: colors.label,
    fontWeight: 500,
  },
  keycap: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 5,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
    fontFamily: MONO_FONT,
    fontSize: text.captionSize,
    fontWeight: 500,
  },
  keycapActive: {
    borderColor: colors.label,
    backgroundColor: colors.label,
    color: colors.elevatedBackground,
  },
  checkbox: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 16,
    height: 16,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 4,
    backgroundColor: colors.secondaryBackground,
    color: colors.elevatedBackground,
  },
  checkboxActive: {
    borderColor: colors.label,
    backgroundColor: colors.label,
  },
  optionText: {
    flex: 1,
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  optionDescription: {
    display: 'block',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 400,
    color: colors.secondaryLabel,
  },
  otherRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  otherInput: {
    flex: 1,
    minWidth: 0,
    height: 32,
    paddingInline: 10,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: {
      default: colors.separator,
      ':focus': colors.accent,
    },
    borderRadius: 8,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    outlineStyle: 'none',
  },
  submitBtn: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: 32,
    paddingInline: 14,
    borderWidth: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.label,
    color: colors.elevatedBackground,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.45,
      cursor: 'default',
    },
  },
  minimizedBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    width: 'fit-content',
    maxWidth: '100%',
    height: 26,
    paddingInline: 10,
    marginBlock: 2,
    marginInline: 4,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: {
      default: colors.elevatedBackground,
      ':hover': colors.hoverFill,
    },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
  },
  error: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.destructive,
  },
});

/**
 * DevinBot-style composer-docked inline question eyebrow (`QuestionOptionsEyebrow`).
 * Renders inside `SessionChatInputArea`'s banner slot above the prompt input with
 * A–Z keycaps (single-select), checkboxes (multi-select), `1 of N` paging,
 * built-in "Something else…" freeform input, Skip, and Minimize (`×`).
 */
export function BotQuestionEyebrow({
  question,
  sessionId,
}: {
  question: BotQuestionDoc;
  sessionId: SessionId;
}) {
  const { t } = useTranslation();
  const otherInputId = useId();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const meta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId))) as
    | SessionMeta
    | undefined;

  const [settledId, setSettledId] = useState<string | null>(null);
  const [minimizedId, setMinimizedId] = useState<string | null>(null);
  const [pageIdx, setPageIdx] = useState(0);
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const [otherDrafts, setOtherDrafts] = useState<Record<string, string>>({});
  const [otherFocused, setOtherFocused] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isVisibleOpen = question.status === 'open' && settledId !== question.id;
  const isMinimized = minimizedId === question.id;
  const questions = question.questions;
  const total = questions.length;
  const safeIdx = total > 0 ? Math.min(Math.max(0, pageIdx), total - 1) : 0;
  const current = questions[safeIdx];

  const isMulti = Boolean(current?.multiSelect);
  const isFreeformOnly = (current?.options.length ?? 0) === 0;
  const isLastPage = safeIdx >= total - 1;
  const currentSelected = current ? (selections[current.id] ?? []) : [];
  const currentOther = current ? (otherDrafts[current.id] ?? '') : '';

  const buildAnswers = (
    overrideId?: string,
    overrideOpts?: string[],
    overrideOther?: string
  ): Record<string, BotQuestionAnswerValue> => {
    const out: Record<string, BotQuestionAnswerValue> = {};
    for (const item of questions) {
      const opts =
        item.id === overrideId && overrideOpts !== undefined
          ? overrideOpts
          : (selections[item.id] ?? []);
      const other = (
        item.id === overrideId && overrideOther !== undefined
          ? overrideOther
          : (otherDrafts[item.id] ?? '')
      ).trim();
      if (item.multiSelect) {
        const values = [...opts, ...(other ? [other] : [])];
        if (values.length > 0) out[item.id] = values;
      } else {
        const value = other || opts[0];
        if (value) out[item.id] = value;
      }
    }
    return out;
  };

  const send = async (
    action:
      | { kind: 'answer'; questionId: string; answers: Record<string, BotQuestionAnswerValue> }
      | { kind: 'skip'; questionId: string }
  ) => {
    if (pending) return;
    if (!runtime?.workspaceId || !meta?.machineId) {
      setError('Session machine is unavailable');
      return;
    }
    setPending(true);
    setError(null);
    const result = await sendBotQuestionAction({
      machineId: meta.machineId,
      workspaceId: runtime.workspaceId,
      sessionId,
      action,
    });
    setPending(false);
    if (!result.ok) {
      setError(result.error ?? 'Could not answer the question');
      return;
    }
    setSettledId(question.id);
  };

  const submitAll = (overrideId?: string, overrideOpts?: string[], overrideOther?: string) => {
    const answers = buildAnswers(overrideId, overrideOpts, overrideOther);
    if (Object.keys(answers).length === 0) {
      setError('Select an option or type an answer first.');
      return;
    }
    void send({ kind: 'answer', questionId: question.id, answers });
  };

  const handleOptionClick = (label: string) => {
    if (pending || !current) return;
    setError(null);
    if (isMulti) {
      setSelections((prev) => {
        const cur = prev[current.id] ?? [];
        const next = cur.includes(label) ? cur.filter((item) => item !== label) : [...cur, label];
        return { ...prev, [current.id]: next };
      });
      return;
    }
    setSelections((prev) => ({ ...prev, [current.id]: [label] }));
    // Clear any stale custom draft for this single-select question so clicking an
    // explicit option never gets silently overridden by leftover "Something else…" text.
    setOtherDrafts((prev) => (prev[current.id] ? { ...prev, [current.id]: '' } : prev));
    if (!isLastPage) {
      setPageIdx(safeIdx + 1);
    } else {
      submitAll(current.id, [label], '');
    }
  };

  useEffect(() => {
    if (!isVisibleOpen || isMinimized || !current || pending) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      );
      if (inEditable) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setMinimizedId(question.id);
        return;
      }
      if (event.key.length === 1 && /^[a-z]$/i.test(event.key)) {
        const idx = event.key.toUpperCase().charCodeAt(0) - 65;
        const opt = current.options[idx];
        if (opt) {
          event.preventDefault();
          handleOptionClick(opt.label);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (!isVisibleOpen || !current) return null;

  if (isMinimized) {
    return (
      <button
        type="button"
        data-bot-question-minimized=""
        onClick={() => setMinimizedId(null)}
        {...stylex.props(styles.minimizedBtn)}
      >
        <MessageSquare size={12} aria-hidden="true" />
        <span>
          {current.header
            ? `${current.header} · ${t('bot.question.show', 'Answer question')}`
            : t('bot.question.show', 'Answer question')}
        </span>
      </button>
    );
  }

  const handleAdvanceOrSubmit = () => {
    if (currentSelected.length === 0 && currentOther.trim() === '' && !current.optional) {
      setError('Choose at least one option or enter a custom response.');
      return;
    }
    setError(null);
    if (!isLastPage) {
      setPageIdx(safeIdx + 1);
    } else {
      submitAll();
    }
  };

  const showSubmit =
    isMulti ||
    isFreeformOnly ||
    total > 1 ||
    Boolean(otherFocused[current.id]) ||
    currentOther.trim().length > 0;

  return (
    <motion.div
      data-bot-question-eyebrow=""
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: 'tween', duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
      {...stylex.props(styles.tray)}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={current.id}
          initial={{ opacity: 0, x: 8 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: -8 }}
          transition={{ type: 'tween', duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
          style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          <div {...stylex.props(styles.header)}>
            <div {...stylex.props(styles.headerCopy)}>
              <div {...stylex.props(styles.questionText)}>{current.question}</div>
              {current.header ? (
                <div {...stylex.props(styles.questionMeta)}>{current.header}</div>
              ) : null}
            </div>
            <div {...stylex.props(styles.controls)}>
              {total > 1 ? (
                <div {...stylex.props(styles.pager)}>
                  <button
                    type="button"
                    aria-label="Previous question"
                    disabled={safeIdx === 0}
                    onClick={() => setPageIdx(Math.max(0, safeIdx - 1))}
                    {...stylex.props(styles.iconBtn)}
                  >
                    <ChevronLeft size={14} aria-hidden="true" />
                  </button>
                  <span>{`${safeIdx + 1} of ${total}`}</span>
                  <button
                    type="button"
                    aria-label="Next question"
                    disabled={isLastPage}
                    onClick={() => setPageIdx(Math.min(total - 1, safeIdx + 1))}
                    {...stylex.props(styles.iconBtn)}
                  >
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                </div>
              ) : null}
              <button
                type="button"
                disabled={pending}
                onClick={() => void send({ kind: 'skip', questionId: question.id })}
                {...stylex.props(styles.skipBtn)}
              >
                {t('bot.question.skip', 'Skip')}
              </button>
              <button
                type="button"
                aria-label="Minimize question"
                onClick={() => setMinimizedId(question.id)}
                {...stylex.props(styles.iconBtn)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>

          {!isFreeformOnly ? (
            <div {...stylex.props(styles.options)}>
              {current.options.map((option, idx) => {
                const letter = String.fromCharCode(65 + (idx % 26));
                const active = currentSelected.includes(option.label);
                return (
                  <button
                    key={`${current.id}-${option.label}`}
                    type="button"
                    disabled={pending}
                    onClick={() => handleOptionClick(option.label)}
                    {...stylex.props(styles.option, active && styles.optionActive)}
                  >
                    {isMulti ? (
                      <span {...stylex.props(styles.checkbox, active && styles.checkboxActive)}>
                        {active ? <Check size={11} strokeWidth={2.5} aria-hidden="true" /> : null}
                      </span>
                    ) : (
                      <span {...stylex.props(styles.keycap, active && styles.keycapActive)}>
                        {letter}
                      </span>
                    )}
                    <span {...stylex.props(styles.optionText)}>
                      {option.label}
                      {option.description ? (
                        <span {...stylex.props(styles.optionDescription)}>
                          {option.description}
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {current.allowCustomAnswer !== false ? (
            <div {...stylex.props(styles.otherRow)}>
              <input
                id={otherInputId}
                type="text"
                value={currentOther}
                onFocus={() => setOtherFocused((prev) => ({ ...prev, [current.id]: true }))}
                onChange={(event) =>
                  setOtherDrafts((prev) => ({ ...prev, [current.id]: event.target.value }))
                }
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    handleAdvanceOrSubmit();
                  }
                }}
                placeholder={t('bot.question.otherPlaceholder', 'Something else…')}
                aria-label="Custom answer"
                {...stylex.props(styles.otherInput)}
              />
              {showSubmit ? (
                <button
                  type="button"
                  disabled={pending}
                  onClick={handleAdvanceOrSubmit}
                  {...stylex.props(styles.submitBtn)}
                >
                  {isLastPage ? t('bot.question.submit', 'Submit') : t('common.next', 'Next')}
                </button>
              ) : null}
            </div>
          ) : showSubmit ? (
            <div {...stylex.props(styles.otherRow)}>
              <button
                type="button"
                disabled={pending}
                onClick={handleAdvanceOrSubmit}
                {...stylex.props(styles.submitBtn)}
              >
                {isLastPage ? t('bot.question.submit', 'Submit') : t('common.next', 'Next')}
              </button>
            </div>
          ) : null}

          {error ? (
            <p role="alert" {...stylex.props(styles.error)}>
              {error}
            </p>
          ) : null}
        </motion.div>
      </AnimatePresence>
    </motion.div>
  );
}

/**
 * Compact transcript receipt rendered for settled (`answered` / `skipped`)
 * `bot_question` items. Open questions dock inside `BotQuestionEyebrow` in the
 * composer tray instead of floating inside the message stream.
 */
export function BotQuestionCard({ question }: { question: BotQuestionDoc; sessionId?: SessionId }) {
  if (question.status === 'withdrawn' || question.status === 'open') return null;

  return (
    <AskUserQuestionCard
      meta={toAskUserQuestionMeta(question)}
      mode={{
        kind: 'readonly',
        answers: question.answers ?? {},
      }}
    />
  );
}
