import * as stylex from '@stylexjs/stylex';
import type { OfficialMcpTemplate } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  tile: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: '8px',
    cornerShape: corner.shape,
    overflow: 'hidden',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    color: colors.label,
  },
  bleed: { backgroundColor: 'transparent' },
  size: (size: number) => ({ width: `${size}px`, height: `${size}px` }),
  initials: {
    color: colors.secondaryLabel,
    fontWeight: 650,
    letterSpacing: '-0.02em',
  },
  initialsText: (size: number) => ({ fontSize: `${Math.round(size * 0.38)}px` }),
});

/** The first letters of the first two words, for a service without a licensed logo. */
const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => Array.from(word)[0]?.toUpperCase() ?? '')
    .join('');

export function OfficialMcpIcon({
  template,
  size = 32,
}: {
  template: Pick<OfficialMcpTemplate, 'name' | 'logo'>;
  size?: number;
}) {
  const logo = template.logo;
  if (!logo)
    return (
      <span
        aria-hidden="true"
        {...stylex.props(
          styles.tile,
          styles.size(size),
          styles.initials,
          styles.initialsText(size)
        )}
      >
        {initialsOf(template.name)}
      </span>
    );
  const inner = logo.fullBleed ? size : Math.round(size * 0.62);
  return (
    <span
      aria-hidden="true"
      {...stylex.props(styles.tile, styles.size(size), logo.fullBleed && styles.bleed)}
    >
      <svg width={inner} height={inner} viewBox={logo.viewBox} focusable="false">
        {logo.shapes.map((shape, index) =>
          shape.kind === 'rect' ? (
            <rect
              key={index}
              width={shape.width}
              height={shape.height}
              rx={shape.rx}
              fill={shape.fill}
            />
          ) : (
            <path key={index} d={shape.d} fill={shape.fill} fillRule={shape.fillRule} />
          )
        )}
      </svg>
    </span>
  );
}
