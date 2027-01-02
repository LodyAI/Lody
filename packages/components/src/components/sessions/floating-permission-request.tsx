import { hasSeparatePlanItem, resolvePlanExitMarkdown } from '../ai-gui/plan-surface';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import * as stylex from '@stylexjs/stylex';
import { AlertCircle, ChevronDown, CircleStop } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Button, ButtonGroup } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { themeEasing, themeSpace } from '../../style/theme-scale.stylex';
import {
  createAskUserQuestionPermissionOutcome,
  extractPermissionResponsePrompt,
  type AskUserQuestionAnswers,
  type MessageContent,
  type SessionId,
  type SessionStatus,
} from '@lody/shared';
import { Menu } from '@/ui/menu';
import { ScrollArea } from '@lody/ui/scroll-area';
import { withClassName } from '@/lib/stylex';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { usePermissionResponse } from '@/hooks/use-permission-response';
import { useKeyboardAwareScrollIntoView } from '@/hooks/use-keyboard-aware-scroll-into-view';
import {
  resolveDismissOptionId,
  resolvePermissionHeading,
  resolvePermissionOptionDescription,
  resolvePermissionOptionTone,
  resolvePermissionQuestionKind,
  resolvePermissionReason,
  resolvePermissionSubject,
  resolveSuggestedOptionId,
  type PermissionOption,
  type PermissionQuestionKind,
  type PermissionRequest,
} from '@/lib/permission-request-presentation';
import {
  clearAskUserQuestionDraft,
  formatRecoveredQuestionDraftText,
  getAskUserQuestionDraft,
  hasRecoverableQuestionDraftText,
  markAskUserQuestionDraftEngaged,
  setAskUserQuestionDraft,
} from '@/lib/ask-user-question-drafts';
import { restorePendingSendDraftToSessionCaches } from './session-chat-input-area';
import { AskUserQuestionCard } from './ask-user-question-card';
import {
  findPendingAsyncAskUserQuestions,
  findPendingAskUserQuestions,
  findPendingPermissions,
  hasPendingAskUserQuestion,
  hasPendingPermissionRequest,
  isSessionActiveForPendingRequests,
  RequestPositionControl,
  usePendingRequestQueue,
  type PendingAskUserQuestion,
  type PendingPermission,
  type PendingPermissionHistorySource,
  type RequestPosition,
} from './pending-permission-queue';

export type { PermissionOption, RequestPosition as PermissionPromptPosition };
export { hasPendingAskUserQuestion, hasPendingPermissionRequest };

type ToolCallContent = Extract<MessageContent, { type: 'tool_call' }>;

/**
 * A block inside a card: the region rung. Its named token collapses into the
 * card in Vesper, so it is the card mixed toward the ink, as the settings
 * editors' blocks are.
 */
const REGION = `color-mix(in oklab, transparent, ${colors.label} 4%)`;
const MONO = 'var(--font-mono, ui-monospace, monospace)';

const styles = stylex.create({
  /** The question sheet rides above the keyboard when it opens. */
  askQuestionScroll: {
    marginInline: themeSpace[3],
    marginBottom: 'calc(0.5rem + var(--native-keyboard-height, 0px))',
    maxHeight: 'calc(100dvh - var(--native-keyboard-height, 0px) - 4rem)',
    transitionProperty: 'margin-bottom',
    transitionDuration: '250ms',
    transitionTimingFunction: themeEasing.out,
  },
  askQuestionAtRest: { marginBottom: themeSpace[2] },
  askQuestionViewport: {
    overscrollBehavior: 'contain',
    paddingBottom: 'max(0px, var(--safe-area-bottom, 0px) - var(--native-keyboard-height, 0px))',
  },
  /** The permission prompt keeps the sheet's own inset. */
  permissionBody: {
    marginInline: themeSpace[3],
    marginBottom: themeSpace[2],
  },
  questionHeaderStrip: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '2px',
    marginBottom: space[1],
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  /**
   * It stands in the composer's place, so it is the composer's rung and scale:
   * a card of small controls, not a dialog. The question, what it is about,
   * and one row of answers.
   */
  card: {
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    maxWidth: 'min(100%, 56rem)',
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    color: colors.label,
    outlineStyle: 'none',
  },
  header: { display: 'flex', alignItems: 'flex-start', gap: space[2], minWidth: 0 },
  headerText: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    minWidth: 0,
  },
  title: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
  },
  description: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  /** The corner: which request of how many, and the way out. */
  corner: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: '2px',
    marginBlockStart: '-4px',
    marginInlineEnd: `calc(-1 * ${space[1.5]})`,
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  /** What would run or be touched, exactly: a block of the card, in code. */
  subject: {
    boxSizing: 'border-box',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: space[3],
    rowGap: space[1],
    maxHeight: '9.5em',
    overflowY: 'auto',
    scrollbarWidth: 'thin',
    overscrollBehavior: 'contain',
    paddingInline: space[3],
    paddingBlock: space[2],
    backgroundColor: REGION,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontFamily: MONO,
    fontSize: text.footnoteSize,
    lineHeight: '18px',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    outline: {
      default: 'none',
      ':focus-visible': '2px solid transparent',
    },
    outlineOffset: '-2px',
  },
  subjectBody: { flexGrow: 1, minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'break-word' },
  subjectLine: { display: 'block', overflowWrap: 'anywhere' },
  subjectEmpty: {
    fontStyle: 'italic',
    color: `color-mix(in oklab, ${colors.label} 15%, ${colors.secondaryLabel})`,
  },
  subjectWhere: {
    marginInlineStart: 'auto',
    maxWidth: '100%',
    overflowWrap: 'anywhere',
    color: `color-mix(in oklab, ${colors.label} 15%, ${colors.secondaryLabel})`,
  },
  subjectCue: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },

  status: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  statusRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[1.5],
  },
  statusIcon: {
    flexShrink: 0,
    width: '14px',
    height: '14px',
    marginTop: '1px',
  },
  statusError: { color: colors.destructive },

  /**
   * The answers: one row at the end, one split button per kind of answer —
   * refuse, then allow — each showing its one-time answer, with the answers
   * that change what happens from now on ("don't ask again", "block this
   * host") in its menu, where a provider's long sentence reads naturally.
   */
  footer: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
    paddingTop: space[1],
  },
  split: {
    minWidth: 0,
    maxWidth: '100%',
  },
  answerButton: {
    minWidth: '24px',
    minHeight: '24px',
  },
  optionLabel: {
    minWidth: 0,
    maxWidth: '32em',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  menuLabel: { paddingBlock: space[1.5], textAlign: 'start' },
  menuChevron: { width: '12px', height: '12px', flexShrink: 0 },
});

function resolveOptionDisplayName(option: PermissionOption, t: TFunction): string {
  if (option.name.trim().length > 0) return option.name;
  switch (resolvePermissionOptionTone(option)) {
    case 'allow':
      return t('sessions.permission.fallbackAllowOnce', 'Allow once');
    case 'allowAlways':
      return t('sessions.permission.fallbackAllowAlways', 'Always allow');
    case 'reject':
      return t('sessions.permission.fallbackRejectOnce', 'Decline');
    case 'rejectAlways':
      return t('sessions.permission.fallbackRejectAlways', 'Always decline');
    default:
      return option.optionId.trim() || t('sessions.permission.otherChoices', 'Choose an answer');
  }
}

export interface PermissionPromptProps {
  toolCall: ToolCallContent;
  permission: PermissionRequest;
  onSelect: (optionId: string) => void;
  /** The option whose answer is on its way; every option waits for it. */
  sendingOptionId?: string | null;
  /** Why the last answer did not arrive. */
  error?: string | null;
  /** False while this client cannot answer yet (the workspace is connecting). */
  isReady?: boolean;
  /** Where this request sits among the pending ones, when there is more than one. */
  position?: RequestPosition;
  /** Stop the agent instead of answering. */
  onStop?: () => void;
  /** True while a stop request is in flight for the active turn. */
  isStopping?: boolean;
  /** Take keyboard focus on arrival when nothing else holds it. */
  autoFocus?: boolean;
  className?: string;
}

/**
 * One permission request at the composer's scale: the question and why, what
 * it is about, and one row of answers at the end — a split button for refusing
 * and one for allowing, each showing its one-time answer (the suggestion
 * primary) with the standing answers in its menu. A long shown answer moves
 * its family into a compact menu trigger. Option names stay the provider's
 * own words, never rewritten, and opening a menu submits no answer.
 *
 * Keyboard: the arrows walk the answers starting from the suggested one, Enter
 * or Space presses the one focused, and Escape refuses once. Enter on the card
 * itself does nothing: a person typing a message when the request replaced the
 * composer must not approve it with the Enter meant for their message.
 */
export function PermissionPrompt({
  toolCall,
  permission,
  onSelect,
  sendingOptionId = null,
  error = null,
  isReady = true,
  position,
  onStop,
  isStopping = false,
  autoFocus = false,
  className,
}: PermissionPromptProps) {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);
  const subjectRef = useRef<HTMLDivElement>(null);
  const answerRefs = useRef(new Map<string, HTMLButtonElement>());
  const questionKind = resolvePermissionQuestionKind(toolCall.kind);
  const heading = resolvePermissionHeading(permission) ?? t(QUESTION_KEYS[questionKind]);
  const reason = resolvePermissionReason(permission);
  const subject = resolvePermissionSubject(toolCall);
  const showEmptyCommand =
    questionKind === 'command' &&
    (!subject || (subject.type === 'command' && !subject.command.trim()));
  const subjectText =
    subject?.type === 'text' && !restates(subject.text, heading) ? subject.text : null;
  const suggestedOptionId = resolveSuggestedOptionId(permission);
  const dismissOptionId = resolveDismissOptionId(permission.options);
  const disabled = !isReady || sendingOptionId !== null;

  // Two families of answer, refuse and allow (an unknown kind keeps the allow
  // family's company: it is an answer, not a refusal). Each shows one answer —
  // the suggestion if it is in the family, else its one-time answer — and keeps
  // the rest behind its chevron, in the provider's order.
  const families = useMemo(() => {
    const build = (members: PermissionOption[], onceTone: 'allow' | 'reject') => {
      if (members.length === 0) return null;
      const main =
        members.find((option) => option.optionId === suggestedOptionId) ??
        members.find((option) => resolvePermissionOptionTone(option) === onceTone) ??
        members[0]!;
      return { main, more: members.filter((option) => option !== main) };
    };
    const refuse = permission.options.filter((option) => {
      const tone = resolvePermissionOptionTone(option);
      return tone === 'reject' || tone === 'rejectAlways';
    });
    const allow = permission.options.filter((option) => !refuse.includes(option));
    return [build(refuse, 'reject'), build(allow, 'allow')].filter(
      (family): family is { main: PermissionOption; more: PermissionOption[] } => family !== null
    );
  }, [permission.options, suggestedOptionId]);
  const answers = families.map((family) => family.main);
  const sendingFamily = families.find(
    (family) =>
      family.main.optionId === sendingOptionId ||
      family.more.some((option) => option.optionId === sendingOptionId)
  );

  useEffect(() => {
    if (!autoFocus) return;
    const active = document.activeElement;
    // Never take focus from something a person is using: only from nothing,
    // which is where it lands when the composer this prompt replaced unmounts.
    if (active && active !== document.body) return;
    cardRef.current?.focus({ preventScroll: true });
  }, [autoFocus, permission.requestId]);

  const focusAnswer = (optionId: string | null | undefined) => {
    if (!optionId) return;
    answerRefs.current.get(optionId)?.focus();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      if (dismissOptionId && !disabled) {
        event.preventDefault();
        onSelect(dismissOptionId);
      } else if (permission.options.length === 0 && onStop && isReady) {
        event.preventDefault();
        onStop();
      }
      return;
    }
    const activeEl = document.activeElement;
    if (activeEl && activeEl === subjectRef.current) {
      return;
    }
    if (
      activeEl instanceof HTMLElement &&
      activeEl.hasAttribute('data-permission-more-trigger') &&
      (event.key === 'ArrowDown' || event.key === 'ArrowUp')
    ) {
      return;
    }
    const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
    const backward = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
    if (!forward && !backward) return;
    if (answers.length === 0) return;
    event.preventDefault();
    const currentIndex = answers.findIndex(
      (option) => answerRefs.current.get(option.optionId) === activeEl
    );
    if (currentIndex === -1) {
      // The first step lands on the suggestion, whichever arrow it was: its
      // family's shown answer, even when the suggestion itself is in a menu.
      const suggestedFamily = families.find(
        (family) =>
          family.main.optionId === suggestedOptionId ||
          family.more.some((option) => option.optionId === suggestedOptionId)
      );
      focusAnswer(suggestedFamily?.main.optionId ?? answers[answers.length - 1]?.optionId);
      return;
    }
    const step = forward ? 1 : -1;
    const next = answers[(currentIndex + step + answers.length) % answers.length];
    focusAnswer(next?.optionId);
  };

  const renderFamily = (family: { main: PermissionOption; more: PermissionOption[] }) => {
    const { main, more } = family;
    const mainDisplayName = resolveOptionDisplayName(main, t);
    const description = resolvePermissionOptionDescription(main);
    const tone = resolvePermissionOptionTone(main);
    // Keep sentences in the reading surface. Full-width characters consume
    // two places in this conservative compact-control label budget.
    const menuOnly =
      Array.from(mainDisplayName).reduce(
        (width, character) => width + (character.codePointAt(0)! > 255 ? 2 : 1),
        0
      ) > 32;
    const variant = main.optionId === suggestedOptionId ? 'primary' : 'secondary';
    const registerAnswer = (node: HTMLButtonElement | null) => {
      if (node) answerRefs.current.set(main.optionId, node);
      else answerRefs.current.delete(main.optionId);
    };
    const renderOptions = (options: PermissionOption[]) => (
      <Menu.Content side="top" align="end">
        {options.map((option) => (
          <Menu.Item
            key={option.optionId}
            data-testid={`permission-option-${option.optionId}`}
            data-tone={resolvePermissionOptionTone(option)}
            onClick={() => onSelect(option.optionId)}
          >
            <span {...stylex.props(styles.optionLabel, styles.menuLabel)}>
              <bdi dir="auto">{resolveOptionDisplayName(option, t)}</bdi>
            </span>
          </Menu.Item>
        ))}
      </Menu.Content>
    );
    if (menuOnly) {
      const label =
        tone === 'reject' || tone === 'rejectAlways'
          ? t('sessions.permission.refuseChoices', 'Decline')
          : tone === 'allow' || tone === 'allowAlways'
            ? t('sessions.permission.allowChoices', 'Allow')
            : t('sessions.permission.otherChoices', 'Choose an answer');
      return (
        <Menu.Root key={main.optionId}>
          <Menu.Trigger
            render={
              <Button
                ref={registerAnswer}
                variant={variant}
                size="small"
                disabled={disabled}
                xstyle={styles.answerButton}
              />
            }
          >
            {sendingFamily === family ? <Spinner size="small" /> : null}
            <bdi dir="auto">{label}</bdi>
            <ChevronDown aria-hidden="true" {...stylex.props(styles.menuChevron)} />
          </Menu.Trigger>
          {renderOptions(
            permission.options.filter((option) => option === main || more.includes(option))
          )}
        </Menu.Root>
      );
    }
    return (
      <ButtonGroup key={main.optionId} {...stylex.props(styles.split)}>
        <Button
          ref={registerAnswer}
          variant={variant}
          size="small"
          disabled={disabled}
          xstyle={styles.answerButton}
          title={description ?? undefined}
          aria-keyshortcuts={main.optionId === dismissOptionId ? 'Escape' : undefined}
          data-testid={`permission-option-${main.optionId}`}
          data-tone={resolvePermissionOptionTone(main)}
          onClick={() => onSelect(main.optionId)}
        >
          {sendingFamily === family ? <Spinner size="small" /> : null}
          <bdi dir="auto">{mainDisplayName}</bdi>
        </Button>
        {more.length > 0 ? (
          <Menu.Root>
            <Menu.Trigger
              render={
                <Button
                  variant={main.optionId === suggestedOptionId ? 'primary' : 'secondary'}
                  size="small"
                  icon
                  disabled={disabled}
                  xstyle={styles.answerButton}
                  data-permission-more-trigger=""
                  aria-label={t('sessions.permission.moreAnswers', 'More answers')}
                />
              }
            >
              <ChevronDown aria-hidden="true" />
            </Menu.Trigger>
            {renderOptions(more)}
          </Menu.Root>
        ) : null}
      </ButtonGroup>
    );
  };

  return (
    <div
      ref={cardRef}
      role="group"
      data-native-tab-scope=""
      data-testid="permission-request-card"
      tabIndex={-1}
      aria-label={heading}
      onKeyDown={handleKeyDown}
      {...withClassName(stylex.props(styles.card), className)}
    >
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.headerText)}>
          <p {...stylex.props(styles.title)} dir="auto">
            {heading}
          </p>
          {reason ? (
            <p {...stylex.props(styles.description)} dir="auto">
              {reason}
            </p>
          ) : null}
          {subjectText ? (
            <p {...stylex.props(styles.description)} dir="auto">
              {subjectText}
            </p>
          ) : null}
        </div>
        {(position && position.total > 1) || onStop ? (
          <div {...stylex.props(styles.corner)}>
            {position && position.total > 1 ? <RequestPositionControl position={position} /> : null}
            {onStop ? (
              <Button
                variant="ghost"
                size="small"
                icon
                disabled={isStopping || !isReady}
                aria-busy={isStopping}
                aria-label={
                  isStopping
                    ? t('sessions.stopping', 'Stopping…')
                    : t('sessions.permission.stop', 'Stop the agent')
                }
                title={
                  isStopping
                    ? t('sessions.stopping', 'Stopping…')
                    : t('sessions.permission.stop', 'Stop the agent')
                }
                onClick={onStop}
              >
                {isStopping ? <Spinner size="small" /> : <CircleStop aria-hidden="true" />}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {(subject && subject.type !== 'text') || showEmptyCommand ? (
        <>
          <div
            ref={subjectRef}
            role="region"
            tabIndex={0}
            {...stylex.props(styles.subject)}
            aria-label={t('sessions.permission.subject', 'What the agent wants to do')}
          >
            <span {...stylex.props(styles.subjectBody)}>
              {showEmptyCommand ? (
                <span {...stylex.props(styles.subjectEmpty)}>
                  {t('sessions.permission.emptyCommand', '(empty command)')}
                </span>
              ) : subject?.type === 'command' ? (
                <bdi dir="auto">{subject.command}</bdi>
              ) : subject?.type === 'paths' ? (
                subject.paths.map((path) => (
                  <span key={path} {...stylex.props(styles.subjectLine)}>
                    <bdi dir="auto">{path}</bdi>
                  </span>
                ))
              ) : null}
            </span>
            {subject?.type === 'command' && subject.cwd ? (
              <span {...stylex.props(styles.subjectWhere)} title={subject.cwd}>
                <bdi dir="auto">
                  {t('sessions.permission.inDirectory', 'in {{path}}', { path: subject.cwd })}
                </bdi>
              </span>
            ) : null}
          </div>
          {subject?.type === 'paths' && subject.paths.length > 6 ? (
            <p {...stylex.props(styles.subjectCue)}>
              {t('sessions.permission.filesCount', '{{count}} files — scroll to review all', {
                count: subject.paths.length,
              })}
            </p>
          ) : null}
        </>
      ) : null}

      {subject?.type === 'command' && subject.truncated ? (
        <p role="note" {...stylex.props(styles.status, styles.statusRow, styles.statusError)}>
          <AlertCircle aria-hidden="true" {...stylex.props(styles.statusIcon)} />
          <span>
            {t(
              'sessions.permission.commandTruncated',
              'This command is longer than 1 KB and only its beginning is shown. Approve only if you trust the rest.'
            )}
          </span>
        </p>
      ) : null}

      {error ? (
        <p role="alert" {...stylex.props(styles.status, styles.statusRow, styles.statusError)}>
          <AlertCircle aria-hidden="true" {...stylex.props(styles.statusIcon)} />
          <span>{error}</span>
        </p>
      ) : !isReady ? (
        <p {...stylex.props(styles.status)}>
          {t('sessions.permission.connecting', 'Connecting to the workspace…')}
        </p>
      ) : null}

      {families.length === 0 ? (
        <p role="status" {...stylex.props(styles.status, styles.statusRow)}>
          <AlertCircle aria-hidden="true" {...stylex.props(styles.statusIcon)} />
          <span>
            {t(
              'sessions.permission.noOptions',
              'No approval options were provided for this request.'
            )}
          </span>
        </p>
      ) : null}

      {families.length > 0 ? (
        <div {...stylex.props(styles.footer)}>{families.map(renderFamily)}</div>
      ) : onStop ? (
        <div {...stylex.props(styles.footer)}>
          <Button
            variant="secondary"
            size="small"
            disabled={!isReady || isStopping}
            aria-busy={isStopping}
            onClick={onStop}
          >
            {isStopping ? <Spinner size="small" /> : <CircleStop aria-hidden="true" />}
            {isStopping
              ? t('sessions.stopping', 'Stopping…')
              : t('sessions.permission.stop', 'Stop the agent')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Whether a line only says again what the question already asked. */
const restates = (line: string, heading: string) => {
  const words = (value: string) =>
    new Set(
      value
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter((word) => word.length > 3)
    );
  const headingWords = words(heading);
  if (headingWords.size === 0) return false;
  const textWords = words(line);
  let shared = 0;
  for (const word of headingWords) if (textWords.has(word)) shared++;
  return shared === headingWords.size && textWords.size <= headingWords.size;
};

const QUESTION_KEYS: Record<PermissionQuestionKind, string> = {
  command: 'sessions.permission.question.command',
  edit: 'sessions.permission.question.edit',
  delete: 'sessions.permission.question.delete',
  move: 'sessions.permission.question.move',
  read: 'sessions.permission.question.read',
  search: 'sessions.permission.question.search',
  fetch: 'sessions.permission.question.fetch',
  plan: 'sessions.permission.question.plan',
  tool: 'sessions.permission.question.tool',
};

export interface FloatingPermissionRequestProps {
  interactions?: import('./use-pending-interactions').InteractionQueue;
  onRespond?: () => void;
  onResolved?: (
    requestId: string,
    kind: 'permission' | 'elicitation',
    outcome: Parameters<ReturnType<typeof usePermissionResponse>['respondToPermission']>[2],
    turnId?: string
  ) => void;
  /** Recover non-secret typed text when a question closes before user submit/cancel. */
  onRecoveredDraft?: (text: string) => void;
  /** Mobile session drawers render outside the workspace keyboard padding. */
  liftAboveKeyboard?: boolean;
  sessionId: SessionId;
  sessionStatus: SessionStatus | undefined;
  sessionHistory: PendingPermissionHistorySource;
  /** Stop the agent instead of answering; the composer holding Stop is hidden. */
  onStop?: () => void;
  /** True while a stop request is in flight for the active turn. */
  isStopping?: boolean;
  /** Take keyboard focus on arrival when nothing else holds it (defaults to true). */
  autoFocus?: boolean;
}

const requestKey = (entry: PendingPermission) => entry.interactionId ?? entry.permission.requestId;
type Sending = { requestId: string; optionId: string } | null;
type SendError = { requestId: string; message: string } | null;

/**
 * Where a person answers what the agent is waiting on. It takes the composer's
 * place — the answer is the next thing the conversation needs from them — and
 * it is the ONLY live surface: the conversation shows the request's place in
 * the turn, never a second set of buttons.
 *
 * Requests are asked one at a time. Several can be pending (parallel tool
 * calls); the prompt says which one of how many this is and walks between
 * them, and answering one brings up the next in the same place.
 */
export function FloatingPermissionRequest({
  interactions,
  onRespond,
  onResolved,
  onRecoveredDraft,
  liftAboveKeyboard = false,
  sessionId,
  sessionStatus,
  sessionHistory,
  onStop,
  isStopping = false,
  autoFocus = true,
}: FloatingPermissionRequestProps) {
  const { t } = useTranslation();
  const { respondToPermission, isReady } = usePermissionResponse();
  const askQuestionScrollRef = useRef<HTMLDivElement>(null);
  const [sending, setSending] = useState<Sending>(null);
  const [sendError, setSendError] = useState<SendError>(null);
  const resolvedByUserRef = useRef<Set<string>>(new Set());
  const prevPendingQuestionsRef = useRef<{ sessionId: SessionId; requestIds: Set<string> }>({
    sessionId,
    requestIds: new Set(),
  });

  const pendingList = useMemo(() => {
    if (interactions) return interactions.pending;
    if (!isSessionActiveForPendingRequests(sessionStatus)) {
      return sessionStatus?.type === 'idle' ? findPendingAsyncAskUserQuestions(sessionHistory) : [];
    }
    return findPendingPermissions(sessionHistory);
  }, [interactions, sessionStatus, sessionHistory]);

  const currentQuestionIds = useMemo(
    () =>
      new Set(
        pendingList
          .filter((entry): entry is PendingAskUserQuestion => entry.askQuestionMeta !== null)
          .map((entry) => entry.permission.requestId)
      ),
    [pendingList]
  );

  useEffect(() => {
    const prev = prevPendingQuestionsRef.current;
    if (prev.sessionId !== sessionId) {
      prevPendingQuestionsRef.current = { sessionId, requestIds: new Set(currentQuestionIds) };
      return;
    }
    if (interactions && (interactions.loading || interactions.failed)) {
      return;
    }
    const disappeared = [...prev.requestIds].filter((id) => !currentQuestionIds.has(id));
    const nextRequestIds = new Set(currentQuestionIds);
    if (disappeared.length > 0) {
      const stillPendingInHistory = !interactions
        ? new Set(
            findPendingAskUserQuestions(sessionHistory).map((entry) => entry.permission.requestId)
          )
        : null;
      for (const reqId of disappeared) {
        const userKey = `${sessionId}:${reqId}`;
        if (resolvedByUserRef.current.has(userKey)) {
          resolvedByUserRef.current.delete(userKey);
          clearAskUserQuestionDraft(sessionId, reqId);
          continue;
        }
        if (stillPendingInHistory?.has(reqId)) {
          nextRequestIds.add(reqId);
          continue;
        }
        const stored = getAskUserQuestionDraft(sessionId, reqId);
        if (!stored) continue;
        clearAskUserQuestionDraft(sessionId, reqId);
        if (!hasRecoverableQuestionDraftText(stored.meta, stored.drafts)) continue;
        const text = formatRecoveredQuestionDraftText(stored.meta, stored.drafts);
        if (!text) continue;
        if (onRecoveredDraft) {
          onRecoveredDraft(text);
        } else {
          restorePendingSendDraftToSessionCaches(sessionId, {
            text,
            mentions: [],
            images: [],
            files: [],
            commentReferences: [],
            visualAnnotationReferences: [],
          });
        }
      }
    }
    prevPendingQuestionsRef.current = { sessionId, requestIds: nextRequestIds };
  }, [currentQuestionIds, interactions, onRecoveredDraft, sessionHistory, sessionId]);

  useKeyboardAwareScrollIntoView(askQuestionScrollRef);

  const { current, position } = usePendingRequestQueue(
    pendingList,
    (entry) => entry.interactionId ?? entry.permission.requestId
  );

  const respond = useCallback(
    async (
      entry: PendingPermission,
      optionId: string,
      outcome: Parameters<typeof respondToPermission>[2]
    ) => {
      if (!isReady || sending) return;
      const userKey = `${sessionId}:${entry.permission.requestId}`;
      onRespond?.();
      setSending({ requestId: requestKey(entry), optionId });
      setSendError(null);
      resolvedByUserRef.current.add(userKey);
      try {
        if (interactions) await interactions.respond(entry, outcome);
        else
          await respondToPermission(sessionId, entry.permission.requestId, outcome, {
            turnId: entry.turnId,
            prompt: extractPermissionResponsePrompt(entry.toolCall) ?? null,
          });
        clearAskUserQuestionDraft(sessionId, entry.permission.requestId);
        onResolved?.(
          entry.permission.requestId,
          entry.askQuestionMeta !== null ? 'elicitation' : 'permission',
          outcome,
          entry.turnId
        );
      } catch (error) {
        resolvedByUserRef.current.delete(userKey);
        console.error('Failed to respond to permission request:', error);
        setSendError({
          requestId: requestKey(entry),
          message: t(
            'sessions.permission.sendFailed',
            "Your answer didn't reach the agent. Try again."
          ),
        });
      } finally {
        setSending(null);
      }
    },
    [interactions, isReady, onResolved, onRespond, respondToPermission, sending, sessionId, t]
  );

  if (!current) {
    if (!interactions?.waiting) return null;
    return (
      <div {...stylex.props(styles.permissionBody)}>
        <ConversationColumn>
          <div {...stylex.props(styles.questionHeaderStrip)} role="status">
            {interactions.loading ? (
              <Spinner size="small" />
            ) : interactions.failed ? (
              t('sessions.permission.unavailable', 'Could not load the request from the agent.')
            ) : (
              t('sessions.permission.checking', 'Waiting for the agent’s request…')
            )}
            <Button variant="ghost" size="small" onClick={interactions.retry}>
              {t('common.retry', 'Retry')}
            </Button>
            {onStop ? (
              <Button variant="ghost" size="small" disabled={isStopping} onClick={onStop}>
                {t('sessions.permission.stop', 'Stop the agent')}
              </Button>
            ) : null}
          </div>
        </ConversationColumn>
      </div>
    );
  }

  // The transcript normally renders the plan above the prompt. If that turn
  // is still missing, the person must be able to review what they approve.
  const plan =
    current.interactionId && current.toolCall.kind === 'switch_mode'
      ? resolvePlanExitMarkdown(current.toolCall)
      : null;
  const showPlan =
    plan &&
    !sessionHistory?.some((turn) => {
      if (turn?.id !== current.turnId) return false;
      const items = (turn.items ?? []) as MessageContent[];
      return (
        hasSeparatePlanItem(items) ||
        items.some(
          (item) =>
            item.type === 'tool_call' &&
            item.toolCallId === current.toolCall.toolCallId &&
            resolvePlanExitMarkdown(item) === plan
        )
      );
    });
  const requestId = requestKey(current);
  const sendingOptionId = sending?.requestId === requestId ? sending.optionId : null;
  const error = sendError?.requestId === requestId ? sendError.message : null;
  const isCurrentQuestion = current.askQuestionMeta !== null;
  const stopLabel = isStopping
    ? t('sessions.stopping', 'Stopping…')
    : t('sessions.permission.stop', 'Stop the agent');

  // Keep each pending form mounted across request navigation. Only the current
  // one is visible and answerable; removing a request releases its local draft.
  return (
    <>
      <ScrollArea
        hidden={!isCurrentQuestion}
        className={
          stylex.props(styles.askQuestionScroll, !liftAboveKeyboard && styles.askQuestionAtRest)
            .className
        }
        viewportClassName={stylex.props(styles.askQuestionViewport).className}
        viewportRef={askQuestionScrollRef}
      >
        <ConversationColumn>
          {position || onStop ? (
            <div {...stylex.props(styles.questionHeaderStrip)}>
              {position ? <RequestPositionControl position={position} /> : null}
              {onStop ? (
                <Button
                  variant="ghost"
                  size="small"
                  icon
                  disabled={isStopping || !isReady}
                  aria-busy={isStopping}
                  aria-label={stopLabel}
                  title={stopLabel}
                  onClick={onStop}
                >
                  {isStopping ? <Spinner size="small" /> : <CircleStop aria-hidden="true" />}
                </Button>
              ) : null}
            </div>
          ) : null}
          {pendingList
            .filter((entry): entry is PendingAskUserQuestion => entry.askQuestionMeta !== null)
            .map((entry) => {
              const isCurrent = requestKey(entry) === requestId;
              return (
                <div
                  key={`${sessionId}:${entry.interactionId ?? entry.permission.requestId}`}
                  hidden={!isCurrent}
                  inert={!isCurrent}
                >
                  <QuestionRequest
                    sessionId={sessionId}
                    entry={entry}
                    isReady={isReady && isCurrent}
                    sendingOptionId={
                      sending?.requestId === requestKey(entry) ? sending.optionId : null
                    }
                    error={sendError?.requestId === requestKey(entry) ? sendError.message : null}
                    isHeld={interactions?.isHeld(entry) ?? false}
                    onHold={interactions?.hold}
                    onRespond={respond}
                  />
                </div>
              );
            })}
        </ConversationColumn>
      </ScrollArea>
      {!isCurrentQuestion ? (
        <div {...stylex.props(styles.permissionBody)}>
          <ConversationColumn>
            {showPlan ? (
              <div
                {...stylex.props(styles.subject)}
                tabIndex={0}
                role="region"
                aria-label={t('sessions.permission.subject', 'What the agent wants to do')}
              >
                <span {...stylex.props(styles.subjectBody)}>{plan}</span>
              </div>
            ) : null}
            <PermissionPrompt
              key={`${sessionId}:${requestId}`}
              toolCall={current.toolCall}
              permission={current.permission}
              isReady={isReady}
              sendingOptionId={sendingOptionId}
              error={error}
              position={position}
              onStop={onStop}
              isStopping={isStopping}
              autoFocus={autoFocus}
              onSelect={(optionId) => {
                void respond(current, optionId, { outcome: 'selected', optionId });
              }}
            />
          </ConversationColumn>
        </div>
      ) : null}
    </>
  );
}

const getOptionIdByKind = (
  options: PermissionOption[],
  predicate: (option: PermissionOption) => boolean
): string | null => options.find(predicate)?.optionId ?? null;

function QuestionRequest({
  sessionId,
  entry,
  isReady,
  sendingOptionId,
  error,
  isHeld,
  onHold,
  onRespond,
}: {
  sessionId: SessionId;
  entry: PendingAskUserQuestion;
  isReady: boolean;
  sendingOptionId: string | null;
  error: string | null;
  isHeld: boolean;
  onHold?: (entry: PendingPermission) => void;
  onRespond: (
    entry: PendingPermission,
    optionId: string,
    outcome: Parameters<ReturnType<typeof usePermissionResponse>['respondToPermission']>[2]
  ) => Promise<void>;
}) {
  const { permission, askQuestionMeta: meta } = entry;
  const stored = getAskUserQuestionDraft(sessionId, permission.requestId);
  const { answerOptionId, cancelOptionId } = useMemo(() => {
    const options = permission.options;
    const answer =
      getOptionIdByKind(options, (option) => option.optionId === 'answer') ??
      getOptionIdByKind(options, (option) => option.kind?.startsWith('allow') === true) ??
      options[0]?.optionId ??
      null;
    const cancel =
      getOptionIdByKind(
        options,
        (option) =>
          option.optionId !== answer &&
          (option.kind?.startsWith('deny') === true || option.kind?.startsWith('reject') === true)
      ) ??
      options.find((option) => option.optionId !== answer)?.optionId ??
      null;
    return { answerOptionId: answer, cancelOptionId: cancel };
  }, [permission.options]);

  return (
    <AskUserQuestionCard
      meta={meta}
      mode={{
        kind: 'interactive',
        isReady,
        disabled: false,
        error,
        initialDrafts: stored?.drafts,
        initialPageIndex: stored?.pageIndex,
        autoResolvePaused: Boolean(stored?.engaged || isHeld),
        onDraftsChange: (drafts, pageIndex) => {
          setAskUserQuestionDraft(sessionId, permission.requestId, {
            sessionId,
            requestId: permission.requestId,
            meta,
            drafts: [...drafts],
            pageIndex,
            engaged: true,
          });
        },
        onUserActivity: () => {
          markAskUserQuestionDraftEngaged(sessionId, permission.requestId, meta);
          onHold?.(entry);
        },
        isPendingSubmit: sendingOptionId !== null && sendingOptionId === answerOptionId,
        isPendingCancel: sendingOptionId !== null && sendingOptionId === cancelOptionId,
        onSubmit: (answers: AskUserQuestionAnswers) => {
          if (!answerOptionId) return;
          void onRespond(
            entry,
            answerOptionId,
            createAskUserQuestionPermissionOutcome(answerOptionId, answers, meta)
          );
        },
        onCancel: () => {
          if (!cancelOptionId) return;
          void onRespond(entry, cancelOptionId, {
            outcome: 'selected',
            optionId: cancelOptionId,
          });
        },
      }}
    />
  );
}
