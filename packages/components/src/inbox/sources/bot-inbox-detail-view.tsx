import * as stylex from '@stylexjs/stylex';
import {
  parsePermissionSubjectRef,
  type BotId,
  type BotInboxCardDoc,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import { Clock, ExternalLink, GitPullRequest, KeyRound } from 'lucide-react';
import { useState } from 'react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { useTranslation } from 'react-i18next';
import { BotAttachmentList } from '@/components/bot/bot-attachment-list';
import { sendBotCollabRequestAction } from '@/components/bot/bot-collab-shared';
import { sendBotInboxAction } from '@/lib/bot-inbox-client';
import { openExternalUrl } from '@/lib/native-browser';

const NARROW = '@media (max-width: 599px), (max-height: 479px)';
const ACCENT_SURFACE = `color-mix(in oklab, ${colors.secondaryBackground}, ${colors.accent} 6%)`;
const ACCENT_BORDER = `color-mix(in oklab, ${colors.separator}, ${colors.accent} 42%)`;
const ACCENT_BADGE_BG = `color-mix(in oklab, transparent, ${colors.accent} 12%)`;
const BLOCKING_BG = `color-mix(in oklab, transparent, ${colors.warning} 14%)`;
const BLOCKING_BORDER = `color-mix(in oklab, transparent, ${colors.warning} 34%)`;

const isSafeHttpUrl = (value: string | undefined): value is string => {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
};

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
    paddingBlock: space[4],
    paddingInline: { default: space[6], [NARROW]: space[3] },
  },
  body: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: 1.55,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  metaRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
    alignItems: 'center',
  },
  metaChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 24,
    paddingInline: space[2],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    whiteSpace: 'nowrap',
  },
  metaChipBlocking: {
    backgroundColor: BLOCKING_BG,
    borderColor: BLOCKING_BORDER,
    color: colors.warning,
  },
  metaLink: {
    cursor: 'pointer',
    fontFamily: 'inherit',
    color: colors.accent,
    backgroundColor: {
      default: ACCENT_SURFACE,
      ':hover': ACCENT_BADGE_BG,
    },
    borderColor: ACCENT_BORDER,
  },
  metaMono: {
    fontFamily:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    fontSize: '0.6875rem',
    letterSpacing: '-0.01em',
  },
  options: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  option: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 3,
    width: '100%',
    paddingBlock: 10,
    paddingInline: 14,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.secondaryBackground,
      ':hover': colors.hoverFill,
    },
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color, border-color',
    transitionDuration: '120ms',
  },
  optionPrimary: {
    backgroundColor: {
      default: ACCENT_SURFACE,
      ':hover': ACCENT_BADGE_BG,
    },
    borderColor: ACCENT_BORDER,
  },
  optionHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    minWidth: 0,
  },
  optionLabel: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  recommendedBadge: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    height: 18,
    paddingInline: 7,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: ACCENT_BADGE_BG,
    color: colors.accent,
    fontSize: '0.6875rem',
    lineHeight: 1,
    fontWeight: 600,
  },
  optionDescription: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  note: {
    boxSizing: 'border-box',
    width: '100%',
    minHeight: 72,
    paddingBlock: 10,
    paddingInline: space[3],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: {
      default: colors.separator,
      ':focus': colors.accent,
    },
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
    resize: 'vertical',
    outlineStyle: 'none',
  },
  footer: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingTop: space[3],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  footerLeft: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  snoozeGroup: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
  },
  snoozeLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    marginInlineStart: space[1],
    marginInlineEnd: 2,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  domainCallout: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: space[3],
    paddingInline: 14,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  domainRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: space[2],
  },
  domainMessage: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    color: colors.label,
    fontWeight: 500,
  },
  domainIcon: {
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  domainMeta: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    fontFamily:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  },
  error: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
  },
});

const snoozeUntil = (preset: 'hour' | 'tomorrow' | 'monday'): number => {
  const now = Date.now();
  if (preset === 'hour') return now + 60 * 60_000;
  const date = new Date(now);
  date.setHours(9, 0, 0, 0);
  if (preset === 'tomorrow') {
    date.setDate(date.getDate() + 1);
    return date.getTime();
  }
  const delta = (8 - date.getDay()) % 7 || 7;
  date.setDate(date.getDate() + delta);
  return date.getTime();
};

const shortSha = (sha: string): string => sha.trim().slice(0, 8);

export function BotInboxDetailView({
  card,
  workspaceId,
  machineId,
  onDone,
}: {
  card: BotInboxCardDoc;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  onOpenBot?: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [note, setNote] = useState('');
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const permissionRef = parsePermissionSubjectRef(card.subjectRef);
  const isDomain =
    card.kind === 'permission' ||
    card.kind === 'secret' ||
    card.kind === 'pr_gate' ||
    card.kind === 'question';
  const collabRequestId = card.subjectRef?.startsWith('collab_request:')
    ? card.subjectRef.slice('collab_request:'.length)
    : null;

  const answerPermission = async (kind: 'allow_once' | 'allow_always' | 'reject_once') => {
    if (!permissionRef || busy || !runtime?.requestSessionInteractions || !currentUserId) return;
    setBusy(true);
    setError(null);
    try {
      const targetSessionId = permissionRef.sessionId as SessionId;
      const listed = (await runtime.requestSessionInteractions(
        machineId,
        targetSessionId,
        currentUserId,
        { action: 'list' }
      )) as {
        type?: string;
        pending?: Array<{
          interactionId?: string;
          turnId?: string;
          toolCall?: {
            permissionRequest?: {
              requestId?: string;
              options?: Array<{ kind?: string; optionId?: string }>;
            };
          };
        }>;
      };
      const pending = listed.pending?.find(
        (entry) => entry.interactionId === permissionRef.interactionId
      );
      const request = pending?.toolCall?.permissionRequest;
      if (!pending || !pending.interactionId || !pending.turnId || !request?.requestId) {
        throw new Error('The permission request is no longer pending');
      }
      const option = request.options?.find((candidate) => candidate.kind === kind);
      const outcome = { outcome: 'selected' as const, optionId: option?.optionId ?? kind };
      const reply = {
        interactionId: pending.interactionId,
        turnId: pending.turnId,
        requestId: request.requestId,
        responseId: crypto.randomUUID(),
        outcome,
      };
      const result = (await runtime.requestSessionInteractions(
        machineId,
        targetSessionId,
        currentUserId,
        { action: 'respond', reply }
      )) as { disposition?: string };
      if (result.disposition === 'rejected') throw new Error('Permission answer was rejected');
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not answer the permission request');
    } finally {
      setBusy(false);
    }
  };

  const runCollab = async (optionId: string) => {
    if (!collabRequestId || busy) return;
    setBusy(true);
    setError(null);
    const base = { toBotId: card.botId as BotId, requestId: collabRequestId };
    const action =
      optionId === 'approve'
        ? { kind: 'approve' as const, ...base, reviewBeforeSend: false }
        : optionId === 'draft'
          ? { kind: 'approve' as const, ...base, reviewBeforeSend: true }
          : optionId === 'decline'
            ? { kind: 'reject' as const, ...base }
            : { kind: 'acknowledge' as const, ...base };
    const response = await sendBotCollabRequestAction({
      bot: { machineId, activeSessionId: card.sourceSessionId as SessionId },
      workspaceId,
      action,
      t,
    });
    setBusy(false);
    if (!response) {
      setError(t('inbox.bot.actionFailed', 'Could not update this card'));
      return;
    }
    onDone();
  };

  const run = async (action: Parameters<typeof sendBotInboxAction>[0]['action']) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await sendBotInboxAction({
      machineId,
      workspaceId,
      sessionId: card.sourceSessionId as never,
      action,
    });
    setBusy(false);
    if (!result.ok) {
      setError(t('inbox.bot.actionFailed', 'Could not update this card'));
      return;
    }
    onDone();
  };

  const effortLabel =
    card.effort === 'quick'
      ? t('inbox.bot.effortQuick', 'Quick')
      : card.effort === 'short'
        ? t('inbox.bot.effortShort', 'Short')
        : card.effort === 'deep'
          ? t('inbox.bot.effortDeep', 'Deep')
          : null;

  const hasMeta = Boolean(
    effortLabel ||
    card.urgency === 'blocking' ||
    card.urgency === 'low' ||
    card.subject?.url ||
    card.subject?.headSha ||
    card.tickets?.length ||
    card.connections?.length
  );

  return (
    <div {...stylex.props(styles.root)} data-bot-inbox-detail="">
      {card.summary || card.details ? (
        <p {...stylex.props(styles.body)}>{card.details || card.summary}</p>
      ) : null}

      {hasMeta ? (
        <div {...stylex.props(styles.metaRow)} data-bot-inbox-meta="">
          {card.urgency === 'blocking' ? (
            <span {...stylex.props(styles.metaChip, styles.metaChipBlocking)}>
              {t('inbox.bot.blocking', 'Blocking')}
            </span>
          ) : card.urgency === 'low' ? (
            <span {...stylex.props(styles.metaChip)}>
              {t('inbox.bot.lowPriority', 'Low priority')}
            </span>
          ) : null}
          {effortLabel ? <span {...stylex.props(styles.metaChip)}>{effortLabel}</span> : null}
          {card.subject?.url ? (
            isSafeHttpUrl(card.subject.url) ? (
              <button
                type="button"
                onClick={() => void openExternalUrl(card.subject!.url!)}
                {...stylex.props(styles.metaChip, styles.metaLink)}
              >
                <span>
                  {card.subject.approvalLabel ||
                    card.subject.filename ||
                    card.subject.kind.toUpperCase()}
                </span>
                <ExternalLink size={11} aria-hidden="true" />
              </button>
            ) : card.subject.approvalLabel || card.subject.filename ? (
              <span {...stylex.props(styles.metaChip)}>
                {card.subject.approvalLabel || card.subject.filename}
              </span>
            ) : null
          ) : null}
          {card.subject?.headSha ? (
            <span {...stylex.props(styles.metaChip, styles.metaMono)}>
              {shortSha(card.subject.headSha)}
            </span>
          ) : null}
          {card.tickets?.map((ticket) => (
            <span key={ticket} {...stylex.props(styles.metaChip, styles.metaMono)}>
              {ticket}
            </span>
          ))}
          {card.connections?.map((connection) => (
            <span key={connection} {...stylex.props(styles.metaChip)}>
              {connection}
            </span>
          ))}
        </div>
      ) : null}

      {card.attachments?.length ? (
        <BotAttachmentList
          attachments={card.attachments}
          sessionId={card.sourceSessionId as never}
        />
      ) : null}
      {permissionRef ? (
        <div {...stylex.props(styles.footer)}>
          <div {...stylex.props(styles.footerLeft)}>
            <Button
              size="small"
              variant="primary"
              disabled={busy}
              onClick={() => void answerPermission('allow_once')}
            >
              {t('sessions.permission.allowChoices', 'Allow')}
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() => void answerPermission('allow_always')}
            >
              {t('sessions.permission.fallbackAllowAlways', 'Always allow')}
            </Button>
          </div>
          <Button
            size="small"
            variant="ghost"
            disabled={busy}
            onClick={() => void answerPermission('reject_once')}
          >
            {t('sessions.permission.refuseChoices', 'Decline')}
          </Button>
        </div>
      ) : isDomain ? (
        <div {...stylex.props(styles.domainCallout)}>
          {card.kind === 'pr_gate' ? (
            <>
              <div {...stylex.props(styles.domainRow)}>
                <span {...stylex.props(styles.domainMessage)}>
                  <GitPullRequest
                    size={14}
                    aria-hidden="true"
                    {...stylex.props(styles.domainIcon)}
                  />
                  <span>
                    {t('inbox.bot.prGateDomain', 'Review this pull request before merging.')}
                  </span>
                </span>
                {card.subject?.url && isSafeHttpUrl(card.subject.url) ? (
                  <Button
                    size="small"
                    variant="secondary"
                    onClick={() => void openExternalUrl(card.subject!.url!)}
                  >
                    <span>{t('inbox.bot.openPr', 'Open PR')}</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
              {card.subject?.headSha ? (
                <span {...stylex.props(styles.domainMeta)}>
                  {t('inbox.bot.prGateHead', {
                    sha: shortSha(card.subject.headSha),
                    defaultValue: 'Head commit: {{sha}}',
                  })}
                </span>
              ) : null}
            </>
          ) : card.kind === 'secret' ? (
            <span {...stylex.props(styles.domainMessage)}>
              <KeyRound size={14} aria-hidden="true" {...stylex.props(styles.domainIcon)} />
              <span>
                {t(
                  'inbox.bot.secretDomain',
                  'Credentials are managed in the native connector dialog.'
                )}
              </span>
            </span>
          ) : (
            t('inbox.bot.domainOwned', 'This card is handled in its own surface.')
          )}
        </div>
      ) : (
        <>
          {card.options?.length ? (
            <div {...stylex.props(styles.options)} role="group">
              {card.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    collabRequestId
                      ? void runCollab(option.id)
                      : void run({ kind: 'resolve', cardId: card.id, optionId: option.id })
                  }
                  {...stylex.props(styles.option, option.recommended && styles.optionPrimary)}
                >
                  <span {...stylex.props(styles.optionHeader)}>
                    <span {...stylex.props(styles.optionLabel)}>{option.label}</span>
                    {option.recommended ? (
                      <span {...stylex.props(styles.recommendedBadge)}>
                        {t('inbox.bot.recommended', 'Recommended')}
                      </span>
                    ) : null}
                  </span>
                  {option.description ? (
                    <span {...stylex.props(styles.optionDescription)}>{option.description}</span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}
          {collabRequestId ? null : (
            <>
              <textarea
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder={t('inbox.bot.notePlaceholder', 'Add a note or answer…')}
                {...stylex.props(styles.note)}
              />

              <div {...stylex.props(styles.footer)}>
                <div {...stylex.props(styles.footerLeft)}>
                  <Button
                    size="small"
                    variant={note.trim().length > 0 ? 'primary' : 'secondary'}
                    disabled={busy || note.trim().length === 0}
                    onClick={() =>
                      void run({ kind: 'resolve', cardId: card.id, note: note.trim() })
                    }
                  >
                    {t('inbox.bot.reply', 'Reply')}
                  </Button>
                  <div {...stylex.props(styles.snoozeGroup)}>
                    <span {...stylex.props(styles.snoozeLabel)}>
                      <Clock size={12} aria-hidden="true" />
                      {t('inbox.bot.snoozeLabel', 'Snooze')}
                    </span>
                    <Button
                      size="small"
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        void run({ kind: 'snooze', cardId: card.id, until: snoozeUntil('hour') })
                      }
                    >
                      {t('inbox.bot.snoozeOneHour', '1h')}
                    </Button>
                    <Button
                      size="small"
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        void run({
                          kind: 'snooze',
                          cardId: card.id,
                          until: snoozeUntil('tomorrow'),
                        })
                      }
                    >
                      {t('inbox.bot.snoozeTomorrow', 'Tomorrow')}
                    </Button>
                    <Button
                      size="small"
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        void run({ kind: 'snooze', cardId: card.id, until: snoozeUntil('monday') })
                      }
                    >
                      {t('inbox.bot.snoozeMonday', 'Monday')}
                    </Button>
                    {card.status === 'snoozed' ? (
                      <Button
                        size="small"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void run({ kind: 'unsnooze', cardId: card.id })}
                      >
                        {t('inbox.bot.unsnooze', 'Unsnooze')}
                      </Button>
                    ) : null}
                  </div>
                </div>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void run({ kind: 'dismiss', cardId: card.id })}
                >
                  {t('inbox.bot.dismiss', 'Dismiss')}
                </Button>
              </div>
            </>
          )}
        </>
      )}

      {error ? <div {...stylex.props(styles.error)}>{error}</div> : null}
    </div>
  );
}
