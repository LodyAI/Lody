import * as stylex from '@stylexjs/stylex';
import type { BotConnectionDoc, BotConnectionRuntimeStatus } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { TFunction } from 'i18next';

const ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 12%)`;
const ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 40%)`;
const SUCCESS_SOFT = `color-mix(in oklab, transparent, ${colors.success} 14%)`;
const WARNING_SOFT = `color-mix(in oklab, transparent, ${colors.warning} 15%)`;
const DANGER_SOFT = `color-mix(in oklab, transparent, ${colors.destructive} 14%)`;
const SUBTLE_FILL = `color-mix(in oklab, transparent, ${colors.label} 4.5%)`;
const SUBTLE_HOVER = `color-mix(in oklab, transparent, ${colors.label} 8%)`;

export const connectorStyles = stylex.create({
  bodyScroll: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: space[3],
    overflowY: 'auto',
    flex: 1,
    minHeight: 0,
  },
  formStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
  },
  fieldBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  fieldLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
  },
  fieldHint: {
    fontSize: text.captionSize,
    lineHeight: '1.45',
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
  chipRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 6,
  },
  selectChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 26,
    paddingInline: 9,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: colors.elevatedBackground, ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    cursor: 'pointer',
  },
  selectChipActive: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
    color: colors.accent,
    fontWeight: 500,
  },
  sectionCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    padding: space[3],
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  statusPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    minHeight: 20,
    paddingBlock: '2px',
    paddingInline: 7,
    borderRadius: radius.full,
    backgroundColor: SUBTLE_FILL,
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  statusPillSuccess: {
    backgroundColor: SUCCESS_SOFT,
    color: colors.success,
  },
  statusPillAccent: {
    backgroundColor: ACCENT_SOFT,
    color: colors.accent,
  },
  statusPillWarn: {
    backgroundColor: WARNING_SOFT,
    color: colors.warning,
  },
  statusPillDanger: {
    backgroundColor: DANGER_SOFT,
    color: colors.destructive,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: radius.full,
    backgroundColor: 'currentColor',
    flexShrink: 0,
  },
  iconActionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 26,
    height: 26,
    borderRadius: radius.medium,
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    cursor: 'pointer',
    flexShrink: 0,
  },
  iconActionBordered: {
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  iconActionDanger: {
    color: { default: colors.secondaryLabel, ':hover': colors.destructive },
    backgroundColor: { default: 'transparent', ':hover': DANGER_SOFT },
  },
  footerBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
    paddingBlock: 10,
    paddingInline: space[3],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    flexShrink: 0,
  },
  footerBarBetween: {
    justifyContent: 'space-between',
  },
  subtleFill: {
    backgroundColor: SUBTLE_FILL,
  },
  subtleInteractive: {
    backgroundColor: { default: SUBTLE_FILL, ':hover': SUBTLE_HOVER },
  },
  hoverSubtle: {
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
  },
  hoverSubtleFill: {
    backgroundColor: { default: colors.elevatedBackground, ':hover': SUBTLE_FILL },
  },
  hoverAccentBorder: {
    borderColor: { default: colors.separator, ':hover': ACCENT_BORDER },
  },
  cardDisabledSurface: {
    borderColor: { default: colors.separator, ':hover': colors.separator },
    backgroundColor: { default: colors.elevatedBackground, ':hover': colors.elevatedBackground },
  },
  accentSelected: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
  },
  accentText: {
    color: colors.accent,
  },
  warningSurface: {
    backgroundColor: WARNING_SOFT,
    color: colors.warning,
  },
  dangerSurface: {
    backgroundColor: DANGER_SOFT,
    color: colors.destructive,
  },
  separatorSoftTop: {
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: `color-mix(in oklab, transparent, ${colors.separator} 60%)`,
  },
});

export type ConnectorItemStatusTone = 'success' | 'accent' | 'warning' | 'danger' | 'muted';

export type ConnectorItemStatus = {
  readonly label: string;
  readonly tone: ConnectorItemStatusTone;
  readonly detail?: string;
};

export function getStatusPillToneStyle(tone: ConnectorItemStatusTone) {
  switch (tone) {
    case 'success':
      return connectorStyles.statusPillSuccess;
    case 'accent':
      return connectorStyles.statusPillAccent;
    case 'warning':
      return connectorStyles.statusPillWarn;
    case 'danger':
      return connectorStyles.statusPillDanger;
    case 'muted':
      return undefined;
  }
}

export function resolveConnectionStatus(
  connection: Pick<BotConnectionDoc, 'enabled' | 'lastError'>,
  runtimeStatus: BotConnectionRuntimeStatus | undefined,
  t: TFunction
): ConnectorItemStatus {
  if (!connection.enabled) {
    return { label: t('bot.triggers.status.paused', 'Paused'), tone: 'muted' };
  }
  const effectiveError = runtimeStatus?.lastError ?? connection.lastError;
  if (runtimeStatus?.state === 'connected') {
    return { label: t('bot.triggers.status.connected', 'Connected'), tone: 'success' };
  }
  if (runtimeStatus?.state === 'connecting') {
    return { label: t('bot.triggers.channel.stateConnecting', 'Connecting…'), tone: 'warning' };
  }
  if (runtimeStatus?.state === 'reconnecting') {
    return {
      label: t('bot.triggers.channel.stateReconnecting', 'Reconnecting…'),
      tone: 'warning',
      ...(effectiveError ? { detail: effectiveError } : {}),
    };
  }
  if (runtimeStatus?.state === 'error' || effectiveError) {
    return {
      label: t('bot.triggers.status.error', 'Error'),
      tone: 'danger',
      ...(effectiveError ? { detail: effectiveError } : {}),
    };
  }
  return {
    label: t('bot.triggers.channel.stateDisconnected', 'Disconnected'),
    tone: 'muted',
  };
}

export function resolveManifestText(t: TFunction, fallback: string, key?: string): string {
  return key ? t(key, fallback) : fallback;
}

export async function runWithSaving<T>(
  setSaving: (saving: boolean) => void,
  task: () => Promise<T>
): Promise<T> {
  setSaving(true);
  try {
    return await task();
  } finally {
    setSaving(false);
  }
}

export async function runWithBusy<T>(
  setBusyId: (id: string | null) => void,
  id: string,
  task: () => Promise<T>
): Promise<T> {
  setBusyId(id);
  try {
    return await task();
  } finally {
    setBusyId(null);
  }
}
