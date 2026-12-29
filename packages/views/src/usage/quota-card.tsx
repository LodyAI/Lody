import * as stylex from '@stylexjs/stylex';
import { Badge } from '@lody/ui/badge';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { AnthropicIcon } from '../icons/anthropic-icon';
import { OpenAIIcon } from '../icons/openai-icon';
import { withClassName } from '../lib/stylex';
import { themeColors } from '../tokens/theme-colors.stylex';

export type QuotaWindowItem = {
  label: string;
  usedPercent: number;
  resetLabel: string;
};

export type QuotaProviderCardData = {
  provider: 'claude' | 'codex';
  name: string;
  windows: readonly QuotaWindowItem[];
};

export type QuotaMachineCardData = {
  id: string;
  name: string;
  meta: string;
  ownerLabel?: string;
  online?: boolean;
  providers: readonly QuotaProviderCardData[];
};

export interface QuotaCardProps {
  machine: QuotaMachineCardData;
  className?: string;
}

const styles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: space[3],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  machineTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  dot: {
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
    flexShrink: 0,
    backgroundColor: themeColors.statusSuccess,
  },
  dotOffline: {
    backgroundColor: colors.tertiaryLabel,
  },
  machineName: {
    fontSize: text.bodySize,
    fontWeight: 600,
    color: colors.label,
  },
  machineMeta: {
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
  },
  providers: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
    gap: space[2],
  },
  providerBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    borderRadius: radius.medium,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
    padding: space[2],
  },
  providerHead: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.subheadlineSize,
    fontWeight: 600,
  },
  windowRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
  },
  windowTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  barTrack: {
    height: '6px',
    width: '100%',
    overflow: 'hidden',
    borderRadius: radius.full,
    backgroundColor: colors.wellBackground,
  },
  barFill: {
    height: '100%',
    borderRadius: radius.full,
    backgroundColor: colors.accent,
  },
  barWarn: {
    backgroundColor: themeColors.statusWarning,
  },
  barFull: {
    backgroundColor: themeColors.statusDanger,
  },
  icon14: { width: '14px', height: '14px', flexShrink: 0 },
});

export function QuotaCard({ machine, className }: QuotaCardProps) {
  return (
    <div {...withClassName(stylex.props(styles.card), className)}>
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.machineTitleRow)}>
          <span {...stylex.props(styles.dot, machine.online === false && styles.dotOffline)} />
          <span {...stylex.props(styles.machineName)}>{machine.name}</span>
          <span {...stylex.props(styles.machineMeta)}>{machine.meta}</span>
        </div>
        {machine.ownerLabel ? <Badge tone="neutral">{machine.ownerLabel}</Badge> : null}
      </div>

      <div {...stylex.props(styles.providers)}>
        {machine.providers.map((provider) => (
          <div key={provider.name} {...stylex.props(styles.providerBox)}>
            <div {...stylex.props(styles.providerHead)}>
              {provider.provider === 'claude' ? (
                <AnthropicIcon {...stylex.props(styles.icon14)} />
              ) : (
                <OpenAIIcon {...stylex.props(styles.icon14)} />
              )}
              <span>{provider.name}</span>
            </div>
            {provider.windows.map((win) => {
              const clamped = Math.min(100, Math.max(0, win.usedPercent));
              return (
                <div key={win.label} {...stylex.props(styles.windowRow)}>
                  <div {...stylex.props(styles.windowTop)}>
                    <span>
                      {win.label} · {clamped}%
                    </span>
                    <span>{win.resetLabel}</span>
                  </div>
                  <div {...stylex.props(styles.barTrack)}>
                    <div
                      {...stylex.props(
                        styles.barFill,
                        clamped >= 95 ? styles.barFull : clamped >= 80 ? styles.barWarn : undefined
                      )}
                      style={{ width: `${clamped}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
