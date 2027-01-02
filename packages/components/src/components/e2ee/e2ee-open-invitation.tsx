import * as stylex from '@stylexjs/stylex';
import lodyIcon from '@/assets/lody-icon.png';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease } from '@lody/ui/tokens/scales.stylex';

const STILL = '@media (prefers-reduced-motion: reduce)';
// It stays behind the front of the envelope all the way.
const emerge = stylex.keyframes({
  from: { opacity: 0, transform: 'translateY(26px)' },
  '30%': { opacity: 1 },
});

const styles = stylex.create({
  letter: {
    animationName: { default: emerge, [STILL]: 'none' },
    animationDuration: '560ms',
    animationDelay: duration.fast,
    animationTimingFunction: ease.standard,
    animationFillMode: 'backwards',
  },
  invitation: {
    display: 'block',
    marginInline: 'auto',
    width: 224,
    maxWidth: '100%',
    height: 'auto',
    fill: colors.background,
    stroke: colors.gray,
    strokeWidth: 0.9,
    strokeLinejoin: 'round',
  },
  lining: { fill: colors.gray5 },
  paper: { fill: colors.elevatedBackground },
  crease: { fill: 'none', stroke: colors.gray3 },
});

/** The letter comes out of its envelope: the person is in. */
export function E2eeOpenInvitation() {
  return (
    <svg
      viewBox="0 0 208 176"
      aria-hidden="true"
      focusable="false"
      {...stylex.props(styles.invitation)}
    >
      {/* Drawn flat, then sheared once, so every edge shares one perspective. */}
      <g transform="matrix(1 -.14 0 1 26 25)">
        <path
          d="M5 63 75 13Q80 10 85 13L159 66V139Q159 146 152 146H12Z"
          {...stylex.props(styles.lining)}
        />
        <path
          d="M0 64Q0 60 4 57L72 11Q78 7 84 11L152 57Q156 60 156 64Z"
          {...stylex.props(styles.lining)}
        />
        <g {...stylex.props(styles.letter)}>
          <rect x="18" y="4" width="120" height="112" rx="6" {...stylex.props(styles.paper)} />
          <rect x="22" y="8" width="112" height="104" rx="3" {...stylex.props(styles.crease)} />
          <image href={lodyIcon} x="40" y="10" width="76" height="76" />
        </g>
        <path d="M0 62 72 104Q78 107 84 104L156 62V134Q156 142 148 142H8Q0 142 0 134Z" />
        <path d="M3 139 65 100M91 100 153 139" {...stylex.props(styles.crease)} />
      </g>
    </svg>
  );
}
