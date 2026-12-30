import * as stylex from '@stylexjs/stylex';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import {
  Archive,
  BatteryCharging,
  Info,
  Layers,
  Rocket,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react';
import {
  matchCompactWhenIdleSettings,
  type AutoDeliverOptions,
  type CompactWhenIdleDetection,
  type CompactWhenIdleOptions,
} from '@lody/shared/automations';
import type { GitHostKind, SessionContextWindowUsage } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { AutoDeliveryOptionsFields } from './session-auto-delivery';
import { Separator } from '@lody/ui/separator';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { formatCompactNumber } from '@/lib/format-compact-number';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { cn } from '@lody/views/lib/cn';
import { SessionAutomationTweakRow } from './session-continuation-note';

export type SessionContinuationTweaksValue = {
  recoverCapacity: boolean;
  archiveAfterMerge: boolean;
  compactWhenIdle: boolean;
  autoDeliver: boolean;
};

export type SessionContinuationTweakAvailability = {
  supported: boolean;
  reason?: string;
};

export type SessionContinuationTweaksProps = {
  value: SessionContinuationTweaksValue;
  onChange: (key: keyof SessionContinuationTweaksValue, checked: boolean) => void;
  disabled?: boolean;
  unavailable?: boolean;
  capabilities?: Partial<
    Record<keyof SessionContinuationTweaksValue, SessionContinuationTweakAvailability>
  >;
  /** Steps chosen for Auto delivery while it is on; shown under its switch. */
  autoDeliverOptions?: AutoDeliverOptions | null;
  onAutoDeliverOptionsChange?: (options: AutoDeliverOptions) => void;
  /** Active host provider for PR vs MR copy. */
  provider?: GitHostKind | null;
  /** Stored idle-compaction options; undefined until the switch is enabled. */
  compactWhenIdleOptions?: CompactWhenIdleOptions | null;
  /** Host-detected facts for idle compaction (cache report, context, native /compact). */
  compactDetection?: CompactWhenIdleDetection | null;
  /** Session facts used when an older Host does not include the detection snapshot. */
  contextWindowUsage?: SessionContextWindowUsage | null;
  nativeCompact?: CompactWhenIdleDetection['nativeCompact'];
  className?: string;
};

function formatCompactSpan(ms: number, t: TFunction): string {
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const hourUnit = t('sessions.continuation.tweaks.compactUnitHour', 'h');
  const minuteUnit = t('sessions.continuation.tweaks.compactUnitMinute', 'm');
  if (hours > 0)
    return minutes > 0 ? `${hours}${hourUnit} ${minutes}${minuteUnit}` : `${hours}${hourUnit}`;
  if (totalMinutes > 0) return `${totalMinutes}${minuteUnit}`;
  return `${Math.max(1, Math.round(ms / 1000))}${t('sessions.continuation.tweaks.compactUnitSecond', 's')}`;
}

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    width: '100%',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingBottom: space[2],
  },
  headerIcon: {
    width: 14,
    height: 14,
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  headerTitle: {
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 650,
    letterSpacing: text.controlTracking,
  },
  headerScope: {
    marginInlineStart: 'auto',
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    whiteSpace: 'nowrap',
  },
  suboptions: {
    paddingInlineStart: 34,
    paddingBottom: space[1.5],
  },
  footer: {
    marginTop: space[2],
    paddingTop: space[2],
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
  },
  details: {
    width: 'min(15rem, calc(100vw - 48px))',
    color: colors.label,
  },
  detailRows: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    margin: 0,
    marginTop: space[3],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  detailRow: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[4],
  },
  detailLabel: {
    color: colors.secondaryLabel,
    flexShrink: 0,
  },
  detailValue: {
    margin: 0,
    marginInlineStart: 'auto',
    textAlign: 'right',
    fontVariantNumeric: 'tabular-nums',
  },
});

function CompactDetailsPopover({
  detection,
  options,
}: {
  detection: CompactWhenIdleDetection;
  options: CompactWhenIdleOptions | null;
}) {
  const { t, i18n } = useTranslation();
  const intlLocale = toIntlLocaleOrEn(i18n.language);
  const effective = options ?? matchCompactWhenIdleSettings(detection);
  const cache = detection.promptCache;
  const cacheValue = cache
    ? cache.retention === 'none'
      ? t('sessions.continuation.tweaks.compactCacheOff', '已关闭（已上报）')
      : typeof cache.ttlMs === 'number'
        ? t('sessions.continuation.tweaks.compactCacheReported', '{{ttl}}（已上报）', {
            ttl: formatCompactSpan(cache.ttlMs, t),
          })
        : t('sessions.continuation.tweaks.compactCacheDetected', '已识别')
    : t('sessions.continuation.tweaks.compactCacheEstimated', '{{ttl}}（估算）', {
        ttl: formatCompactSpan(effective.cacheTtlMs, t),
      });
  const nativeValue =
    detection.nativeCompact === 'supported'
      ? t('sessions.continuation.tweaks.compactNativeSupported', '可用')
      : detection.nativeCompact === 'unknown'
        ? t('sessions.continuation.tweaks.compactNativeUnknown', '尚未识别')
        : detection.nativeCompact === 'unavailable'
          ? t('sessions.continuation.tweaks.compactNativeUnavailable', '不可用')
          : undefined;
  const rows: Array<{ key: string; label: string; value: string }> = [
    {
      key: 'threshold',
      label: t('sessions.continuation.tweaks.compactThresholdLabel', '阈值'),
      value: formatCompactNumber(effective.contextTokens, intlLocale),
    },
    {
      key: 'cache',
      label: t('sessions.continuation.tweaks.compactCacheLabel', '缓存'),
      value: cacheValue,
    },
    {
      key: 'lead',
      label: t('sessions.continuation.tweaks.compactLeadLabel', '提前'),
      value: formatCompactSpan(effective.leadTimeMs, t),
    },
  ];
  if (detection.context)
    rows.push({
      key: 'context',
      label: t('sessions.continuation.tweaks.compactContextLabel', '上下文'),
      value: t('sessions.continuation.tweaks.compactContextValue', '{{used}} / {{size}}', {
        used: formatCompactNumber(detection.context.used, intlLocale),
        size: formatCompactNumber(detection.context.size, intlLocale),
      }),
    });
  if (nativeValue !== undefined)
    rows.push({
      key: 'native',
      label: t('sessions.continuation.tweaks.compactNativeLabel', '/compact'),
      value: nativeValue,
    });
  return (
    <Popover.Root>
      <Popover.Trigger
        openOnHover
        render={<Button variant="ghost" size="mini" icon />}
        aria-label={t(
          'sessions.continuation.tweaks.compactDetailsTrigger',
          '查看空闲压缩配置与识别结果'
        )}
      >
        <Info size={13} strokeWidth={1.8} aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Content side="top" align="end" initialFocus={false}>
        <div {...stylex.props(styles.details)}>
          <Popover.Title>
            {t('sessions.continuation.tweaks.compact', '空闲时自动压缩')}
          </Popover.Title>
          <dl {...stylex.props(styles.detailRows)}>
            {rows.map((row) => (
              <div key={row.key} {...stylex.props(styles.detailRow)}>
                <dt {...stylex.props(styles.detailLabel)}>{row.label}</dt>
                <dd {...stylex.props(styles.detailValue)}>{row.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}

export const SESSION_CONTINUATION_TWEAK_ROWS = [
  {
    key: 'recoverCapacity',
    icon: BatteryCharging,
    titleKey: 'sessions.continuation.tweaks.recover',
    title: '容量恢复后继续',
    descriptionKey: 'sessions.continuation.tweaks.recoverDescription',
    description: '额度耗尽或模型满载时自动重试，遵循会话停止状态',
  },
  {
    key: 'archiveAfterMerge',
    icon: Archive,
    titleKey: 'sessions.continuation.tweaks.archive',
    title: '合并后自动归档',
    descriptionKey: 'sessions.continuation.tweaks.archiveDescription',
    description: '包括子会话和排队消息',
  },
  {
    key: 'compactWhenIdle',
    icon: Layers,
    titleKey: 'sessions.continuation.tweaks.compact',
    title: '空闲时自动压缩',
    descriptionKey: 'sessions.continuation.tweaks.compactDescription',
    description: '达到配置的上下文阈值后压缩',
  },
  {
    key: 'autoDeliver',
    icon: Rocket,
    titleKey: 'sessions.continuation.tweaks.autoDeliver',
    title: '自动交付',
    descriptionKey: 'sessions.continuation.tweaks.autoDeliverDescription',
    description: 'Keeps the current PR moving; off after merge',
  },
] as const satisfies ReadonlyArray<{
  key: keyof SessionContinuationTweaksValue;
  icon: LucideIcon;
  titleKey: string;
  title: string;
  descriptionKey: string;
  description: string;
}>;

/**
 * The per-Session behaviors, kept as small switches rather than a
 * settings page. The Host owns their semantics; this surface says what each one
 * will and will not do, and disables one it cannot support.
 */
export function SessionContinuationTweaks({
  value,
  onChange,
  disabled = false,
  unavailable = false,
  capabilities,
  autoDeliverOptions,
  onAutoDeliverOptionsChange,
  provider,
  compactWhenIdleOptions,
  compactDetection,
  contextWindowUsage,
  nativeCompact,
  className,
}: SessionContinuationTweaksProps) {
  const { t } = useTranslation();
  const rootSx = stylex.props(styles.root);
  const detection: CompactWhenIdleDetection = {
    ...(compactDetection ?? {}),
    ...(compactDetection?.context ? {} : contextWindowUsage ? { context: contextWindowUsage } : {}),
    ...(!compactDetection?.nativeCompact && nativeCompact ? { nativeCompact } : {}),
  };
  const thresholdOverWindow =
    value.compactWhenIdle &&
    detection.context !== undefined &&
    compactWhenIdleOptions != null &&
    compactWhenIdleOptions.contextTokens > detection.context.size;
  const compactUnavailableReason =
    detection.nativeCompact === 'unavailable'
      ? t(
          'sessions.continuation.tweaks.compactUnavailableReason',
          '当前 Agent 未提供原生 /compact，自动压缩不会触发'
        )
      : undefined;

  return (
    <div {...rootSx} className={cn(rootSx.className, className)}>
      <div {...stylex.props(styles.header)}>
        <SlidersHorizontal {...stylex.props(styles.headerIcon)} size={14} strokeWidth={1.8} />
        <span {...stylex.props(styles.headerTitle)}>
          {t('sessions.continuation.tweaks.title', '自动化设置')}
        </span>
        <span {...stylex.props(styles.headerScope)}>
          {t('sessions.continuation.tweaks.scope', '仅适用于此会话')}
        </span>
      </div>

      {SESSION_CONTINUATION_TWEAK_ROWS.map((row) => {
        const rowCapabilities =
          row.key === 'compactWhenIdle' && compactUnavailableReason
            ? {
                ...capabilities,
                compactWhenIdle: {
                  supported: false,
                  reason: compactUnavailableReason,
                },
              }
            : capabilities;
        const availability = rowCapabilities?.[row.key];
        const supported = availability?.supported ?? true;
        const Icon = row.icon;
        const options =
          row.key === 'autoDeliver' && value.autoDeliver && autoDeliverOptions ? (
            <div {...stylex.props(styles.suboptions)}>
              <AutoDeliveryOptionsFields
                size="mini"
                value={autoDeliverOptions}
                disabled={disabled}
                onChange={(next) => onAutoDeliverOptionsChange?.(next)}
              />
            </div>
          ) : null;
        const thresholdWarning = row.key === 'compactWhenIdle' && supported && thresholdOverWindow;
        const description = !supported
          ? (availability?.reason ??
            t('sessions.continuation.tweaks.unsupported', '当前会话不支持'))
          : thresholdWarning
            ? t('sessions.continuation.tweaks.compactThresholdOverWindow', '阈值超过上下文窗口')
            : row.key === 'autoDeliver' && provider === 'gitlab'
              ? t(
                  'sessions.continuation.tweaks.autoDeliverDescriptionMr',
                  'Keeps the current MR moving; off after merge'
                )
              : t(row.descriptionKey, row.description);
        return (
          <div key={row.key}>
            <SessionAutomationTweakRow
              icon={Icon}
              title={t(row.titleKey, row.title)}
              description={description}
              trailingAccessory={
                row.key === 'compactWhenIdle' ? (
                  <CompactDetailsPopover
                    detection={detection}
                    options={compactWhenIdleOptions ?? null}
                  />
                ) : undefined
              }
              checked={value[row.key]}
              disabled={disabled || !supported}
              unsupported={!supported || thresholdWarning}
              onCheckedChange={(checked) => onChange(row.key, checked)}
              dataAttributes={{ 'data-session-continuation-tweak': row.key }}
            />
            {options}
          </div>
        );
      })}

      <Separator />
      <div {...stylex.props(styles.footer)} role={unavailable ? 'status' : undefined}>
        {unavailable
          ? t(
              'sessions.continuation.tweaks.unavailable',
              'Settings are temporarily unavailable. Retrying…'
            )
          : t(
              'sessions.continuation.tweaks.footer',
              '设置立即生效。关闭设置不会取消已触发的操作。'
            )}
      </div>
    </div>
  );
}
