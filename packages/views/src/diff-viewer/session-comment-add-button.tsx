import { Plus } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { withClassName } from '../lib/stylex';
import { themeColors } from '../tokens/theme-colors.stylex';
import { themeDuration, themeRadius, themeShadow, themeSpace } from '../tokens/theme-scale.stylex';

const styles = stylex.create({
  button: {
    display: 'flex',
    height: themeSpace[5],
    width: themeSpace[5],
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.sm,
    backgroundColor: {
      default: themeColors.primary,
      '@media (hover: hover)': {
        default: null,
        ':hover': `color-mix(in oklab, ${themeColors.primary} 90%, transparent)`,
      },
    },
    boxShadow: themeShadow.xs,
    scale: { default: null, ':active': '95% 95%' },
    color: themeColors.primaryForeground,
    transitionProperty: 'all',
    transitionDuration: themeDuration[100],
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
  },
  glyph: { height: themeSpace[3], width: themeSpace[3] },
});

export interface SessionCommentAddButtonProps {
  onClick: () => void;
  className?: string;
  xstyle?: stylex.StyleXStyles;
}

export function SessionCommentAddButton({
  onClick,
  className,
  xstyle,
}: SessionCommentAddButtonProps) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      {...withClassName(stylex.props(styles.button, xstyle), className)}
      aria-label={t('sessions.fileDiff.addComment', 'Add comment')}
    >
      <Plus {...stylex.props(styles.glyph)} />
    </button>
  );
}
