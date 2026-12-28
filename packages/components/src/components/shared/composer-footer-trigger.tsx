import { forwardRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Button, type ButtonProps } from '@lody/ui/button';
import { button } from '@lody/ui/button/button.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { composerSurface } from '@/components/shared/composer-surface';

export interface ComposerFooterTriggerProps extends ButtonProps {
  /** Collapse a labelled trigger into a 28px square when the composer face is narrow. */
  compact?: boolean;
  /** Keep focusable (e.g. for a tooltip) while dropping hover and open fills. */
  inert?: boolean;
}

const styles = stylex.create({
  /**
   * Restate all three ghost states together so StyleX keeps default, hover and
   * popup-open in step (setting `default: null` in an override would strip
   * `Button`'s `ghostLabel` color).
   */
  ghost: {
    backgroundColor: {
      default: 'transparent',
      ':hover': button.ghostHover,
      ':is([data-popup-open], [data-state="open"])': button.ghostHover,
    },
    color: {
      default: button.ghostLabel,
      ':hover': colors.label,
      ':is([data-popup-open], [data-state="open"])': colors.label,
    },
  },
  /** Labelled footer controls use regular weight and can shrink inside the face slot. */
  labeled: {
    minWidth: 0,
    maxWidth: '100%',
    flexShrink: 1,
    justifyContent: 'flex-start',
    overflow: 'hidden',
    paddingInline: space[2],
    fontWeight: 400,
    fontVariationSettings: "'opsz' 18",
    textAlign: 'start',
  },
  inert: {
    backgroundColor: 'transparent',
    color: button.ghostLabel,
    cursor: 'default',
  },
});

/**
 * Shared trigger button for composer footer controls (`+`, run config, permission).
 * Wraps `@lody/ui/button` at the small (28px) ghost step so every control in the
 * row shares one radius, hit box, icon box and hover/open state.
 */
export const ComposerFooterTrigger = forwardRef<HTMLElement, ComposerFooterTriggerProps>(
  function ComposerFooterTrigger(
    {
      type = 'button',
      variant = 'ghost',
      size = 'small',
      icon = false,
      compact = false,
      inert = false,
      xstyle,
      ...rest
    },
    ref
  ) {
    return (
      <Button
        ref={ref}
        type={type}
        variant={variant}
        size={size}
        icon={icon}
        xstyle={[
          variant === 'ghost' && styles.ghost,
          !icon && styles.labeled,
          !icon && compact && composerSurface.triggerCompact,
          inert && styles.inert,
          xstyle,
        ]}
        {...rest}
      />
    );
  }
);
