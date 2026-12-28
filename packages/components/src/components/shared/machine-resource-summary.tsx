import * as stylex from '@stylexjs/stylex';
import type { LodyMachinePresenceResources } from '@lody/shared';
import type { ReactNode } from 'react';
import { Cpu, HardDrive, MemoryStick, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { Tooltip } from '@lody/ui/tooltip';
import { space, text } from '@lody/ui/tokens/scales.stylex';

type MetricTone = 'normal' | 'warning' | 'critical';

/** 1 TiB expressed in 0.1 GiB integer units (1024 * 10). */
const TIB_IN_TENTHS_GIB = 10_240;

const styles = stylex.create({
  row: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[3],
    rowGap: '2px',
    fontSize: text.captionSize,
    lineHeight: '15px',
    fontWeight: 400,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  item: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    whiteSpace: 'nowrap',
  },
  track: {
    position: 'relative',
    width: '28px',
    height: '5px',
    flexShrink: 0,
    overflow: 'hidden',
    borderRadius: '999px',
    backgroundColor: colors.trayBackground,
  },
  fill: {
    position: 'absolute',
    insetBlock: 0,
    insetInlineStart: 0,
    minWidth: '2px',
    borderRadius: '999px',
    backgroundColor: colors.tertiaryLabel,
  },
  fillWidth: (width: string) => ({ width }),
  fillWarning: {
    backgroundColor: colors.warning,
  },
  fillCritical: {
    backgroundColor: colors.destructive,
  },
  value: {
    minWidth: '3ch',
  },
  icon: {
    width: '11px',
    height: '11px',
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  valueWarning: {
    color: colors.warning,
    fontWeight: 500,
  },
  valueCritical: {
    color: colors.destructive,
    fontWeight: 500,
  },
  iconWarning: {
    color: colors.warning,
  },
  iconCritical: {
    color: colors.destructive,
  },
  suffix: {
    color: colors.tertiaryLabel,
  },
});

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0';
  if (value >= 100) return `${Math.round(value)}`;
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}` : rounded.toFixed(1);
}

function pickUnit(tenthsGiB: number): { divisor: number; suffix: string } {
  if (tenthsGiB >= TIB_IN_TENTHS_GIB) return { divisor: TIB_IN_TENTHS_GIB, suffix: 'T' };
  return { divisor: 10, suffix: 'G' };
}

function formatTenthsGiB(tenthsGiB: number): string {
  const safe = Math.max(0, tenthsGiB);
  const unit = pickUnit(safe);
  return `${formatCompactNumber(safe / unit.divisor)}${unit.suffix}`;
}

function formatTenthsGiBPair(numeratorTenthsGiB: number, totalTenthsGiB: number): string {
  const safeNum = Math.max(0, numeratorTenthsGiB);
  const safeTotal = Math.max(1, totalTenthsGiB);
  const totalUnit = pickUnit(safeTotal);
  const numUnit = pickUnit(safeNum);
  if (safeNum === 0 || numUnit.suffix === totalUnit.suffix) {
    const numVal = safeNum / totalUnit.divisor;
    const totalVal = safeTotal / totalUnit.divisor;
    return `${formatCompactNumber(numVal)}/${formatCompactNumber(totalVal)}${totalUnit.suffix}`;
  }
  return `${formatCompactNumber(safeNum / numUnit.divisor)}${numUnit.suffix}/${formatCompactNumber(safeTotal / totalUnit.divisor)}${totalUnit.suffix}`;
}

function getCpuTone(cpuPercent: number, logicalCores: number): MetricTone {
  const capacity = Math.max(1, logicalCores) * 100;
  const ratio = cpuPercent / capacity;
  if (ratio >= 0.95) return 'critical';
  if (ratio >= 0.85) return 'warning';
  return 'normal';
}

function getMemoryTone(usedTenthsGiB: number, totalTenthsGiB: number): MetricTone {
  if (totalTenthsGiB <= 0) return 'normal';
  const ratio = usedTenthsGiB / totalTenthsGiB;
  if (ratio >= 0.95) return 'critical';
  if (ratio >= 0.85) return 'warning';
  return 'normal';
}

function getDiskTone(freeTenthsGiB: number, totalTenthsGiB: number): MetricTone {
  if (totalTenthsGiB <= 0) return 'normal';
  const freeRatio = freeTenthsGiB / totalTenthsGiB;
  if (freeRatio <= 0.05 || freeTenthsGiB < 50) return 'critical';
  if (freeRatio <= 0.1 || freeTenthsGiB < 150) return 'warning';
  return 'normal';
}

export type MachineResourceSummaryData = {
  cpuPercent: number;
  cpuCores: number;
  cpuRatio: number;
  cpuPct: number;
  cpuTone: MetricTone;
  memRatio: number;
  memPct: number;
  memTone: MetricTone;
  memText: string;
  disk: {
    usedRatio: number;
    usedPct: number;
    tone: MetricTone;
    freeText: string;
    pairText: string;
  } | null;
};

export function summarizeMachineResources(
  resources: LodyMachinePresenceResources
): MachineResourceSummaryData {
  const cpuPercent = Math.max(0, Math.round(resources.cp));
  const cpuCores = Math.max(1, Math.round(resources.cc));
  const cpuRatio = clampRatio(cpuPercent / (cpuCores * 100));
  const memRatio = resources.mt > 0 ? clampRatio(resources.mu / resources.mt) : 0;
  const hasDisk =
    typeof resources.df === 'number' && typeof resources.dt === 'number' && resources.dt > 0;
  const diskUsedRatio = hasDisk ? clampRatio(1 - resources.df! / resources.dt!) : 0;
  return {
    cpuPercent,
    cpuCores,
    cpuRatio,
    cpuPct: Math.round(cpuRatio * 100),
    cpuTone: getCpuTone(cpuPercent, cpuCores),
    memRatio,
    memPct: Math.round(memRatio * 100),
    memTone: getMemoryTone(resources.mu, resources.mt),
    memText: formatTenthsGiBPair(resources.mu, resources.mt),
    disk: hasDisk
      ? {
          usedRatio: diskUsedRatio,
          usedPct: Math.round(diskUsedRatio * 100),
          tone: getDiskTone(resources.df!, resources.dt!),
          freeText: formatTenthsGiB(resources.df!),
          pairText: formatTenthsGiBPair(resources.df!, resources.dt!),
        }
      : null,
  };
}

export function formatMachineResourceText(
  resources: LodyMachinePresenceResources,
  freeSuffix = 'free'
): string {
  const summary = summarizeMachineResources(resources);
  if (!summary.disk) {
    return `${summary.cpuPercent}%/${summary.cpuCores}c · ${summary.memText}`;
  }
  return `${summary.cpuPercent}%/${summary.cpuCores}c · ${summary.memText} · ${summary.disk.pairText} ${freeSuffix}`;
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function MetricMeter({
  icon: Icon,
  ratio,
  tone,
  title,
  children,
}: {
  icon: LucideIcon;
  ratio: number;
  tone: MetricTone;
  title: string;
  children: ReactNode;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={300}
        render={<span {...stylex.props(styles.item)} aria-label={title} />}
      >
        <Icon
          {...stylex.props(
            styles.icon,
            tone === 'warning' && styles.iconWarning,
            tone === 'critical' && styles.iconCritical
          )}
          aria-hidden="true"
        />
        <span {...stylex.props(styles.track)} aria-hidden="true">
          <span
            {...stylex.props(
              styles.fill,
              tone === 'warning' && styles.fillWarning,
              tone === 'critical' && styles.fillCritical,
              styles.fillWidth(`${Math.round(clampRatio(ratio) * 100)}%`)
            )}
          />
        </span>
        <span
          {...stylex.props(
            styles.value,
            tone === 'warning' && styles.valueWarning,
            tone === 'critical' && styles.valueCritical
          )}
          aria-hidden="true"
        >
          {children}
        </span>
      </Tooltip.Trigger>
      <Tooltip.Content side="top">{title}</Tooltip.Content>
    </Tooltip.Root>
  );
}

export function MachineResourceSummary({
  resources,
  xstyle,
}: {
  resources: LodyMachinePresenceResources;
  xstyle?: stylex.StyleXStyles;
}) {
  const { t } = useTranslation();
  const summary = summarizeMachineResources(resources);

  return (
    <Tooltip.Provider>
      <span {...stylex.props(styles.row, xstyle)}>
        <MetricMeter
          icon={Cpu}
          ratio={summary.cpuRatio}
          tone={summary.cpuTone}
          title={t(
            'chat.machineSelector.cpuTitle',
            'CPU usage {{percent}}% across {{cores}} cores',
            {
              percent: summary.cpuPercent,
              cores: summary.cpuCores,
            }
          )}
        >
          {summary.cpuPct}%
        </MetricMeter>
        <MetricMeter
          icon={MemoryStick}
          ratio={summary.memRatio}
          tone={summary.memTone}
          title={t('chat.machineSelector.memoryTitle', 'Memory used: {{pair}}', {
            pair: summary.memText,
          })}
        >
          {summary.memPct}%
        </MetricMeter>
        {summary.disk ? (
          <MetricMeter
            icon={HardDrive}
            ratio={summary.disk.usedRatio}
            tone={summary.disk.tone}
            title={t('chat.machineSelector.diskTitle', 'Disk available: {{pair}}', {
              pair: summary.disk.pairText,
            })}
          >
            {summary.disk.freeText}{' '}
            <span {...stylex.props(summary.disk.tone === 'normal' && styles.suffix)}>
              {t('chat.machineSelector.diskFreeSuffix', 'free')}
            </span>
          </MetricMeter>
        ) : null}
      </span>
    </Tooltip.Provider>
  );
}
