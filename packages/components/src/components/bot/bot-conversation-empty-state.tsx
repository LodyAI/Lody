import * as stylex from '@stylexjs/stylex';
import type { BotProfile } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { LodyBotMascot } from './lody-bot-icon';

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
});

/**
 * UI-only empty state shown for newly created or reset Bot conversations before
 * the first user turn. Keeps conversation history clean so no synthetic
 * assistant greeting biases the model's voice.
 */
export function BotConversationEmptyState({ profile }: { profile: BotProfile }) {
  return (
    <div {...stylex.props(styles.root)} data-testid="bot-conversation-empty-state">
      <div {...stylex.props(styles.inner)}>
        {profile.avatarUrl ? (
          <div {...stylex.props(styles.avatarFrame)}>
            <img
              src={profile.avatarUrl}
              alt=""
              draggable={false}
              {...stylex.props(styles.avatarImg)}
            />
          </div>
        ) : (
          <LodyBotMascot size={72} />
        )}
        <h2 {...stylex.props(styles.title)}>{profile.name}</h2>
      </div>
    </div>
  );
}
