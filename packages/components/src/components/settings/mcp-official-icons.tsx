import * as stylex from '@stylexjs/stylex';
import type { OfficialMcpTemplateId } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner } from '@lody/ui/tokens/scales.stylex';
import { OFFICIAL_MCP_MARKS } from './mcp-official-marks';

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
  monogram: {
    backgroundColor: '#3B5BDB',
    color: '#FFFFFF',
    fontWeight: 650,
    letterSpacing: '-0.02em',
  },
  monogramText: (size: number) => ({ fontSize: `${Math.round(size * 0.4)}px` }),
});

/** Marks that already are a full tile are drawn edge to edge rather than inset. */
const FULL_BLEED: ReadonlySet<OfficialMcpTemplateId> = new Set(['context7']);

/** Services without a mark in a licensed source keep a monogram. */
const MONOGRAMS: Partial<Record<OfficialMcpTemplateId, string>> = { deepwiki: 'DW' };

export function OfficialMcpIcon({
  templateId,
  size = 32,
}: {
  templateId: OfficialMcpTemplateId;
  size?: number;
}) {
  const mark = OFFICIAL_MCP_MARKS[templateId];
  if (!mark)
    return (
      <span
        aria-hidden="true"
        {...stylex.props(
          styles.tile,
          styles.size(size),
          styles.monogram,
          styles.monogramText(size)
        )}
      >
        {MONOGRAMS[templateId] ?? templateId.slice(0, 2).toUpperCase()}
      </span>
    );
  const bleed = FULL_BLEED.has(templateId);
  const inner = bleed ? size : Math.round(size * 0.62);
  return (
    <span
      aria-hidden="true"
      {...stylex.props(styles.tile, styles.size(size), bleed && styles.bleed)}
    >
      <svg width={inner} height={inner} viewBox={mark.viewBox} focusable="false">
        {mark.shapes.map((shape, index) =>
          shape.kind === 'rect' ? (
            <rect
              key={index}
              width={shape.width}
              height={shape.height}
              rx={shape.rx}
              fill={shape.fill}
            />
          ) : (
            <path key={index} d={shape.d} fill={shape.fill} />
          )
        )}
      </svg>
    </span>
  );
}
