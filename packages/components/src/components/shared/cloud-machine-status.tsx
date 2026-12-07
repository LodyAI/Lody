import * as stylex from '@stylexjs/stylex';
import { AlertCircle, Cloud, Moon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { CloudMachineShape } from '@lody/cloud-api';
import { Badge } from '@lody/ui/badge';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius } from '@lody/ui/tokens/scales.stylex';
import {
  formatCloudMachineShapeCompactLabel,
  formatCloudMachineShapeLabel,
  type CloudMachineDisplayState,
} from '@/lib/cloud-machines';

const onlineHaloBreathe = stylex.keyframes({
  '0%, 100%': { transform: 'scale(0.875)', opacity: 0.12 },
  '50%': { transform: 'scale(1.2)', opacity: 0.28 },
});

const styles = stylex.create({
  dot: {
    position: 'relative',
    flexShrink: 0,
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.tertiaryLabel,
  },
  dotXs: {
    width: '6px',
    height: '6px',
  },
  dotMedium: {
    width: '10px',
    height: '10px',
  },
  dotAwake: {
    backgroundColor: colors.success,
  },
  dotAwakeRingXs: {
    boxShadow: `0 0 0 2px color-mix(in oklab, ${colors.success} 18%, transparent)`,
  },
  dotAwakeRingSmall: {
    boxShadow: `0 0 0 3px color-mix(in oklab, ${colors.success} 20%, transparent)`,
  },
  dotAwakeRingMedium: {
    boxShadow: `0 0 0 4px color-mix(in oklab, ${colors.success} 20%, transparent)`,
  },
  onlineHalo: {
    position: 'absolute',
    inset: '-3px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.success,
    opacity: 0.2,
    pointerEvents: 'none',
    animationName: {
      default: onlineHaloBreathe,
      '@media (prefers-reduced-motion: reduce)': 'none',
    },
    animationDuration: '2.8s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
  },
  glyphSmall: {
    width: '12px',
    height: '12px',
    flexShrink: 0,
  },
  glyphMedium: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
  },
  glyphSleeping: {
    color: colors.warning,
  },
  glyphError: {
    color: colors.destructive,
  },
  iconFill: {
    width: '100%',
    height: '100%',
  },
  spinnerWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
});

export function CloudMachineStatusIndicator({
  displayState,
  label,
  size = 'sm',
  breathe = false,
}: {
  displayState: CloudMachineDisplayState;
  label?: string;
  size?: 'xs' | 'sm' | 'md';
  breathe?: boolean;
}) {
  const decorative = !label;
  if (
    displayState === 'provisioning' ||
    displayState === 'waking' ||
    displayState === 'updating_spec'
  ) {
    return (
      <span
        role={decorative ? undefined : 'img'}
        aria-label={label}
        aria-hidden={decorative || undefined}
        title={label}
        {...stylex.props(styles.spinnerWrap)}
      >
        <Spinner size="small" label={null} />
      </span>
    );
  }
  if (displayState === 'asleep' || displayState === 'stopping') {
    return (
      <Moon
        role={decorative ? undefined : 'img'}
        aria-label={label}
        aria-hidden={decorative || undefined}
        {...stylex.props(
          size === 'md' ? styles.glyphMedium : styles.glyphSmall,
          styles.glyphSleeping
        )}
      />
    );
  }
  if (displayState === 'error') {
    return (
      <AlertCircle
        role={decorative ? undefined : 'img'}
        aria-label={label}
        aria-hidden={decorative || undefined}
        {...stylex.props(size === 'md' ? styles.glyphMedium : styles.glyphSmall, styles.glyphError)}
      />
    );
  }
  return (
    <span
      role={decorative ? undefined : 'img'}
      aria-label={label}
      aria-hidden={decorative || undefined}
      title={label}
      {...stylex.props(
        styles.dot,
        size === 'xs' && styles.dotXs,
        size === 'md' && styles.dotMedium,
        styles.dotAwake,
        !breathe &&
          (size === 'md'
            ? styles.dotAwakeRingMedium
            : size === 'xs'
              ? styles.dotAwakeRingXs
              : styles.dotAwakeRingSmall)
      )}
    >
      {breathe ? <span aria-hidden {...stylex.props(styles.onlineHalo)} /> : null}
    </span>
  );
}

export function CloudMachineSpecBadge({
  shape,
  compact = true,
  showIcon = true,
}: {
  shape: CloudMachineShape;
  compact?: boolean;
  showIcon?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Badge icon={showIcon ? <Cloud aria-hidden {...stylex.props(styles.iconFill)} /> : undefined}>
      {compact
        ? formatCloudMachineShapeCompactLabel(shape, t)
        : formatCloudMachineShapeLabel(shape, t)}
    </Badge>
  );
}
