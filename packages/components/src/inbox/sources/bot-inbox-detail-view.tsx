import * as stylex from '@stylexjs/stylex';
import type { BotInboxCardDoc, MachineId, WorkspaceId } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BotAttachmentList } from '@/components/bot/bot-attachment-list';
import { sendBotInboxAction } from '@/lib/bot-inbox-client';
import { openExternalUrl } from '@/lib/native-browser';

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
    gap: space[3],
    minWidth: 0,
    paddingBlock: space[1],
  },
  header: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    minWidth: 0,
  },
  eyebrow: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  title: {
    margin: 0,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  body: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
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
    gap: 2,
    paddingBlock: space[2],
    paddingInline: space[3],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.secondaryBackground,
      ':hover': colors.hoverFill,
    },
    textAlign: 'start',
    cursor: 'pointer',
  },
  optionPrimary: {
    borderColor: colors.accent,
  },
  optionLabel: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
  },
  optionDescription: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  note: {
    minHeight: 64,
    paddingBlock: space[2],
    paddingInline: space[3],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    resize: 'vertical',
  },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[2],
    alignItems: 'center',
  },
  error: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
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
    paddingBlock: 2,
    paddingInline: space[2],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
  },
  metaLink: {
    cursor: 'pointer',
    color: colors.accent,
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

export function BotInboxDetailView({
  card,
  workspaceId,
  machineId,
  onOpenBot,
  onDone,
}: {
  card: BotInboxCardDoc;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  onOpenBot: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isDomain =
    card.kind === 'permission' ||
    card.kind === 'secret' ||
    card.kind === 'pr_gate' ||
    card.kind === 'question';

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

  return (
    <div {...stylex.props(styles.root)} data-bot-inbox-detail="">
      <div {...stylex.props(styles.header)}>
        <span {...stylex.props(styles.eyebrow)}>
          {t('bot.needsYouIsland.peekEyebrow', 'Needs your call')}
        </span>
        <h3 {...stylex.props(styles.title)}>{card.title}</h3>
      </div>
      {card.summary || card.details ? (
        <div {...stylex.props(styles.body)}>{card.details || card.summary}</div>
      ) : null}
      {card.effort ||
      card.urgency === 'blocking' ||
      card.urgency === 'low' ||
      card.subject?.url ||
      card.tickets?.length ||
      card.connections?.length ? (
        <div {...stylex.props(styles.metaRow)} data-bot-inbox-meta="">
          {card.urgency === 'blocking' || card.urgency === 'low' ? (
            <span {...stylex.props(styles.metaChip)}>{card.urgency}</span>
          ) : null}
          {card.effort ? <span {...stylex.props(styles.metaChip)}>{card.effort}</span> : null}
          {card.subject?.url ? (
            isSafeHttpUrl(card.subject.url) ? (
              <button
                type="button"
                onClick={() => void openExternalUrl(card.subject!.url!)}
                {...stylex.props(styles.metaChip, styles.metaLink)}
              >
                {card.subject.approvalLabel ||
                  card.subject.filename ||
                  card.subject.kind.toUpperCase()}
              </button>
            ) : card.subject.approvalLabel || card.subject.filename ? (
              <span {...stylex.props(styles.metaChip)}>
                {card.subject.approvalLabel || card.subject.filename}
              </span>
            ) : null
          ) : null}
          {card.tickets?.map((ticket) => (
            <span key={ticket} {...stylex.props(styles.metaChip)}>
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
      {isDomain ? (
        <div {...stylex.props(styles.body)}>
          {t('inbox.bot.domainOwned', 'This card is handled in its own surface.')}
        </div>
      ) : (
        <>
          {card.options?.length ? (
            <div {...stylex.props(styles.options)}>
              {card.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run({ kind: 'resolve', cardId: card.id, optionId: option.id })
                  }
                  {...stylex.props(styles.option, option.recommended && styles.optionPrimary)}
                >
                  <span {...stylex.props(styles.optionLabel)}>{option.label}</span>
                  {option.description ? (
                    <span {...stylex.props(styles.optionDescription)}>{option.description}</span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}
          <textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t('inbox.bot.notePlaceholder', 'Add a note or answer…')}
            {...stylex.props(styles.note)}
          />
          <div {...stylex.props(styles.actions)}>
            <Button
              size="small"
              variant="secondary"
              disabled={busy || note.trim().length === 0}
              onClick={() => void run({ kind: 'resolve', cardId: card.id, note: note.trim() })}
            >
              {t('inbox.bot.reply', 'Reply')}
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run({ kind: 'snooze', cardId: card.id, until: snoozeUntil('hour') })
              }
            >
              {t('inbox.bot.snoozeHour', 'Snooze 1 hour')}
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run({ kind: 'snooze', cardId: card.id, until: snoozeUntil('tomorrow') })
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
      <div {...stylex.props(styles.actions)}>
        <Button
          size="small"
          variant="secondary"
          onClick={() => {
            onOpenBot();
            onDone();
          }}
        >
          {t('inbox.openConversation', 'Open conversation')}
        </Button>
      </div>
      {error ? <div {...stylex.props(styles.error)}>{error}</div> : null}
    </div>
  );
}
