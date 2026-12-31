import * as stylex from '@stylexjs/stylex';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, radius, space, text as type } from '@lody/ui/tokens/scales.stylex';
import type { RecoveryUnlockMethod } from '@/components/settings/e2ee/recovery-port';
import { E2eeNamedButton } from './e2ee-named-button';

const styles = stylex.create({
  choice: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[3],
    paddingInline: space[2],
    marginInline: `calc(-1 * ${space[2]})`,
  },
  interactive: {
    borderRadius: radius.medium,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': colors.hoverFill },
      ':active': colors.hoverFill,
    },
  },
  choiceText: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: space[2],
    rowGap: space[1],
    flex: 1,
    minWidth: 0,
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    overflowWrap: 'anywhere',
  },
  choiceTitle: { fontWeight: 500 },
  choiceHint: {
    gridColumn: 2,
    color: colors.secondaryLabel,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
  },
  disabled: { opacity: control.disabledOpacity },
  choiceAction: {
    paddingInline: space[1],
    backgroundColor: 'transparent',
    // Keep the action and its description one hit target, including the gap between them.
    '::after': {
      content: '""',
      position: 'absolute',
      inset: 0,
    },
  },
  icon: { flexShrink: 0, color: colors.secondaryLabel },
});

/** One row to press: a way to recover, or another way on. */
export function E2eeRecoveryChoice({
  icon: Icon,
  title,
  text,
  method,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  title: string;
  text?: ReactNode;
  method?: RecoveryUnlockMethod;
  disabled: boolean;
  onClick: () => void;
}) {
  const label = useId();
  const description = useId();
  return (
    <li {...stylex.props(styles.choice, !disabled && styles.interactive)}>
      <span {...stylex.props(styles.choiceText, disabled && styles.disabled)}>
        <Icon
          size={18}
          height={type.bodyLeading}
          aria-hidden="true"
          {...stylex.props(styles.icon)}
        />
        <span id={label} {...stylex.props(styles.choiceTitle)}>
          {title}
        </span>
        {text && (
          <span id={description} {...stylex.props(styles.choiceHint)}>
            {text}
          </span>
        )}
      </span>
      <E2eeNamedButton
        size="medium"
        variant="ghost"
        aria-labelledby={label}
        aria-describedby={text ? description : undefined}
        data-lost-all-method={method}
        xstyle={styles.choiceAction}
        disabled={disabled}
        // A prompt that was dismissed leaves the focus where it was.
        focusableWhenDisabled
        onClick={onClick}
      >
        <ChevronRight size={16} aria-hidden="true" {...stylex.props(styles.icon)} />
      </E2eeNamedButton>
    </li>
  );
}
