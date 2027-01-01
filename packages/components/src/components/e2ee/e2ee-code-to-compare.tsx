import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';
import { settingsSurface } from '../settings/surface';

const NARROW = '@media (max-width: 360px)';

const styles = stylex.create({
  code: {
    margin: 0,
    direction: 'ltr',
    fontFamily: 'var(--font-mono)',
    fontSize: type.titleSize,
    lineHeight: `calc(${type.titleLeading} + ${space[2]})`,
    letterSpacing: { default: '0.06em', [NARROW]: '0.02em' },
    wordSpacing: { default: '0.5em', [NARROW]: '0.2em' },
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'center',
    userSelect: 'all',
    color: colors.label,
  },
});

/** The safety number of a request to join: whoever asks reads it out, and whoever lets them
 * in compares it. Its six groups break in the same place on both screens. */
export function E2eeCodeToCompare({ code }: { code: string }) {
  const groups = code.split(' ');
  return (
    <p
      data-testid="e2ee-code-to-compare"
      data-text-selectable=""
      {...stylex.props(settingsSurface.formBlock, styles.code)}
    >
      {`${groups.slice(0, 3).join(' ')} `}
      <br />
      {groups.slice(3).join(' ')}
    </p>
  );
}
