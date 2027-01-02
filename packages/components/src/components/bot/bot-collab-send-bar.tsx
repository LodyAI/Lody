import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { Bell, Bot, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ColleagueSendMode } from './bot-collab-request-send';

const styles = stylex.create({
  sendModeBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexWrap: 'wrap',
    paddingBlock: 6,
    paddingInline: 10,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.secondaryLabel,
  },
  sendModeLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  sendModeGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 4,
  },
  sendModePill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 24,
    paddingInline: 8,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.full,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
  },
  sendModePillActive: {
    backgroundColor: colors.elevatedBackground,
    borderColor: colors.separator,
    color: colors.label,
    fontWeight: 600,
  },
});

export function BotCollabSendModeBanner({
  targetName,
  mode,
  modes = ['notify', 'request', 'assistant'],
  willAttachText = false,
  onChange,
}: {
  targetName: string;
  mode: ColleagueSendMode;
  modes?: readonly ColleagueSendMode[];
  /** The text is long enough to travel as a file. */
  willAttachText?: boolean;
  onChange: (next: ColleagueSendMode) => void;
}) {
  const { t } = useTranslation();
  const options: Record<ColleagueSendMode, { label: string; icon: typeof Bell }> = {
    notify: { label: t('bot.collab.sendModeNotify', 'Notify'), icon: Bell },
    request: { label: t('bot.collab.sendModeRequest', 'Request help'), icon: Sparkles },
    assistant: {
      label: t('bot.collab.sendModeAssistant', 'Let my assistant handle it'),
      icon: Bot,
    },
  };
  return (
    <div {...stylex.props(styles.sendModeBanner)} data-bot-collab-send-mode={mode}>
      <div {...stylex.props(styles.sendModeLeft)}>
        <span>
          {mode === 'assistant'
            ? t('bot.collab.sendModeAssistantHint', 'Only your assistant receives this')
            : willAttachText
              ? t(
                  'bot.collab.sendModeFileHint',
                  '{{name}} receives the full text as an attachment',
                  {
                    name: targetName,
                  }
                )
              : t('bot.collab.sendModeWholeHint', '{{name}} receives this whole message', {
                  name: targetName,
                })}
        </span>
      </div>
      <div
        {...stylex.props(styles.sendModeGroup)}
        role="group"
        aria-label={t('bot.collab.sendModeTo', 'To {{name}}', { name: targetName })}
      >
        {modes.map((option) => {
          const { label, icon: Icon } = options[option];
          return (
            <button
              key={option}
              type="button"
              aria-pressed={mode === option}
              data-bot-collab-mode={option}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChange(option)}
              {...stylex.props(styles.sendModePill, mode === option && styles.sendModePillActive)}
            >
              <Icon size={11} aria-hidden="true" />
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Shown when a message names several people, which only the user's own assistant can handle. */
export function BotCollabMultipleTargetsHint() {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.sendModeBanner)} data-bot-collab-send-mode="multiple">
      {t(
        'bot.collab.sendModeMultiple',
        'You can message one colleague at a time. Your assistant will handle this.'
      )}
    </div>
  );
}
