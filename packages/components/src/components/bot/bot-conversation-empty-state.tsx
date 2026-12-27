import * as stylex from '@stylexjs/stylex';
import type { BotProfile } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { LodyBotMascot } from './lody-bot-icon';

const SUBTLE_PILL_BG = `color-mix(in oklab, transparent, ${colors.label} 4.5%)`;

const styles = stylex.create({
  root: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '100%',
    width: '100%',
    paddingInline: space[6],
    paddingBlock: space[8],
    textAlign: 'center',
  },
  inner: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[3],
    maxWidth: 420,
  },
  avatarFrame: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 72,
    height: 72,
    borderRadius: radius.full,
    overflow: 'hidden',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.wellBackground,
  },
  avatarImg: {
    display: 'block',
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    userSelect: 'none',
  },
  title: {
    margin: 0,
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 600,
    color: colors.label,
    textWrap: 'balance',
  },
  descriptionPill: {
    margin: 0,
    paddingBlock: space[1],
    paddingInline: space[3],
    borderRadius: radius.full,
    backgroundColor: SUBTLE_PILL_BG,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
  subtitle: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
});

/**
 * UI-only empty state shown for newly created or reset Bot conversations before
 * the first user turn. Keeps conversation history clean so no synthetic
 * assistant greeting biases the model's voice.
 */
export function BotConversationEmptyState({ profile }: { profile: BotProfile }) {
  const { t } = useTranslation();
  const isSpecialist = profile.botKind === 'specialist';
  const subtitle = isSpecialist
    ? t(
        'bot.emptyState.specialistSubtitle',
        'Send a message to get started, or manage connectors in the right panel.'
      )
    : t(
        'bot.emptyState.subtitle',
        'Send a message to get started, or track active tasks and connectors in the right panel.'
      );

  return (
    <div {...stylex.props(styles.root)} data-testid="bot-conversation-empty-state">
      <div {...stylex.props(styles.inner)}>
        {profile.avatarUrl ? (
          <div {...stylex.props(styles.avatarFrame)}>
            <img
              src={profile.avatarUrl}
              alt={profile.name}
              draggable={false}
              {...stylex.props(styles.avatarImg)}
            />
          </div>
        ) : (
          <LodyBotMascot size={72} />
        )}
        <h2 {...stylex.props(styles.title)}>{profile.name}</h2>
        {profile.description ? (
          <p {...stylex.props(styles.descriptionPill)}>{profile.description}</p>
        ) : null}
        <p {...stylex.props(styles.subtitle)}>{subtitle}</p>
      </div>
    </div>
  );
}
