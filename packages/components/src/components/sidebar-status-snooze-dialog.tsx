import { colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { themeSpace as appSpace } from '../style/theme-scale.stylex';
import * as stylex from '@stylexjs/stylex';
import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlarmClock, Timer } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { ContextMenu } from '@/ui/armed-overlays';
import { Dialog } from '@/ui/dialog';
import { useTheme } from '@/theme-provider';
import { formatSnoozeCountdown } from '@lody/shared';
import { buildLocalizedSnoozePresets } from '@/lib/sidebar-status-group';

export type CustomSnoozeDialogTarget = {
  sessionId: string;
  title: string;
};

function toLocalDateTimeInputValue(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultCustomSnoozeMs(now: Date): number {
  const target = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  target.setSeconds(0, 0);
  const rem = target.getMinutes() % 15;
  if (rem !== 0) target.setMinutes(target.getMinutes() + (15 - rem));
  return target.getTime();
}

export function CustomSnoozeDialog({
  target,
  now,
  onClose,
  onConfirm,
}: {
  target: CustomSnoozeDialogTarget | null;
  now: Date;
  onClose: () => void;
  onConfirm: (sessionId: string, snoozedUntil: number) => void;
}) {
  const { t } = useTranslation();
  const { theme, resolvedTheme } = useTheme();
  const inputId = useId();
  const feedbackId = useId();
  const safeNow = now instanceof Date ? now : new Date();
  const [openFor, setOpenFor] = useState<CustomSnoozeDialogTarget | null>(null);
  const [value, setValue] = useState(() =>
    toLocalDateTimeInputValue(defaultCustomSnoozeMs(safeNow))
  );
  const [selectedPresetKey, setSelectedPresetKey] = useState<string | null>(null);

  if (target !== openFor) {
    setOpenFor(target);
    if (target) {
      setValue(toLocalDateTimeInputValue(defaultCustomSnoozeMs(safeNow)));
      setSelectedPresetKey(null);
    }
  }

  const isDark =
    resolvedTheme === 'dark' ||
    (theme === 'system' &&
      typeof document !== 'undefined' &&
      document.documentElement.classList.contains('dark'));
  const colorSchemeStyle = isDark ? styles.colorSchemeDark : styles.colorSchemeLight;

  const nowMs = safeNow.getTime();
  const parsedMs = useMemo(() => {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }, [value]);

  const isValid = parsedMs !== null && parsedMs > nowMs;
  const previewCountdown = isValid ? formatSnoozeCountdown(parsedMs, nowMs) : null;

  const quickOffsets = useMemo(
    () => [
      {
        key: '1h',
        label: t('sidebar.status.snooze.quick1h', '1h'),
        inputValue: toLocalDateTimeInputValue(nowMs + 60 * 60 * 1000),
      },
      {
        key: '4h',
        label: t('sidebar.status.snooze.quick4h', '4h'),
        inputValue: toLocalDateTimeInputValue(nowMs + 4 * 60 * 60 * 1000),
      },
      {
        key: '2d',
        label: t('sidebar.status.snooze.quick2d', '2d'),
        inputValue: toLocalDateTimeInputValue(nowMs + 2 * 24 * 60 * 60 * 1000),
      },
      {
        key: '1w',
        label: t('sidebar.status.snooze.quick1w', '1w'),
        inputValue: toLocalDateTimeInputValue(nowMs + 7 * 24 * 60 * 60 * 1000),
      },
    ],
    [nowMs, t]
  );

  const activePresetKey = isValid
    ? (quickOffsets.find((preset) => preset.inputValue === value)?.key ?? selectedPresetKey)
    : null;

  const handleSubmit = () => {
    if (!target || !isValid || parsedMs === null) return;
    onConfirm(target.sessionId, parsedMs);
    onClose();
  };

  return (
    <Dialog.Root
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Content width={384} xstyle={colorSchemeStyle}>
        <Dialog.Header>
          <Dialog.Title>{t('sidebar.status.snooze.customTitle', 'Snooze until…')}</Dialog.Title>
          {target?.title ? (
            <Dialog.Description xstyle={styles.targetTitle}>{target.title}</Dialog.Description>
          ) : null}
        </Dialog.Header>

        <div {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.presets)}>
            {quickOffsets.map((preset) => {
              const isActive = activePresetKey === preset.key;
              return (
                <Button
                  key={preset.key}
                  type="button"
                  variant={isActive ? 'primary' : 'secondary'}
                  size="small"
                  aria-pressed={isActive}
                  xstyle={styles.presetButton}
                  onClick={() => {
                    setValue(preset.inputValue);
                    setSelectedPresetKey(preset.key);
                  }}
                >
                  {preset.label}
                </Button>
              );
            })}
          </div>

          <div {...stylex.props(styles.field)}>
            <label htmlFor={inputId} {...stylex.props(styles.fieldLabel)}>
              {t('sidebar.status.snooze.pickDateTime', 'Return to Focus at')}
            </label>
            <Input
              id={inputId}
              type="datetime-local"
              value={value}
              min={toLocalDateTimeInputValue(nowMs + 60_000)}
              aria-invalid={!isValid}
              aria-describedby={feedbackId}
              xstyle={[styles.dateInput, colorSchemeStyle]}
              onChange={(event) => {
                const nextValue = event.target.value;
                setValue(nextValue);
                const matched = quickOffsets.find((preset) => preset.inputValue === nextValue);
                setSelectedPresetKey(matched?.key ?? null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleSubmit();
                }
              }}
            />
          </div>

          {previewCountdown ? (
            <div
              id={feedbackId}
              role="status"
              aria-live="polite"
              {...stylex.props(styles.countdownRow)}
            >
              <Timer {...stylex.props(styles.countdownIcon)} aria-hidden="true" />
              <span>
                {t('sidebar.status.snooze.returnsIn', 'Returns to Focus in {{countdown}}', {
                  countdown: previewCountdown,
                })}
              </span>
            </div>
          ) : (
            <div id={feedbackId} role="alert" {...stylex.props(styles.errorText)}>
              {t('sidebar.status.snooze.mustBeFuture', 'Choose a time in the future.')}
            </div>
          )}
        </div>

        <Dialog.Footer xstyle={styles.footer}>
          <Button variant="secondary" size="small" onClick={onClose}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button size="small" onClick={handleSubmit} disabled={!isValid}>
            {t('sidebar.status.snooze.confirm', 'Snooze')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/**
 * Shared Later submenu for Workspace session context menus. Base UI portals
 * mount submenu content only when opened, so presets evaluate on demand.
 */
export function SessionRowSnoozeSubmenu({
  sessionId,
  title,
  onSnooze,
  onBeginCustomSnooze,
}: {
  sessionId: string;
  title: string;
  onSnooze: (sessionId: string, snoozedUntil: number) => void;
  onBeginCustomSnooze: (sessionId: string, title: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <ContextMenu.Submenu>
      <ContextMenu.SubmenuTrigger icon={AlarmClock}>
        {t('sessions.contextMenu.snooze', 'Later')}
      </ContextMenu.SubmenuTrigger>
      <ContextMenu.SubmenuContent xstyle={styles.submenuContent}>
        {buildLocalizedSnoozePresets(new Date(), t).map((preset) => (
          <ContextMenu.Item key={preset.id} onClick={() => onSnooze(sessionId, preset.timestamp)}>
            <span {...stylex.props(styles.presetRow)}>
              <span>{preset.label}</span>
              <span {...stylex.props(styles.presetCountdown)}>{preset.countdown}</span>
            </span>
          </ContextMenu.Item>
        ))}
        <ContextMenu.Separator />
        <ContextMenu.Item icon={Timer} onClick={() => onBeginCustomSnooze(sessionId, title)}>
          {t('sessions.contextMenu.snoozeCustom', 'Custom time…')}
        </ContextMenu.Item>
      </ContextMenu.SubmenuContent>
    </ContextMenu.Submenu>
  );
}

const styles = stylex.create({
  submenuContent: {
    minWidth: '188px',
  },
  presetRow: {
    display: 'flex',
    width: '100%',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: appSpace[3],
  },
  presetCountdown: {
    fontSize: uiText.captionSize,
    fontVariantNumeric: 'tabular-nums',
    color: uiColors.secondaryLabel,
  },
  // The browser draws the native calendar icon and picker popup from color-scheme
  // rather than the app's CSS variables, so match the active resolved theme.
  colorSchemeDark: {
    colorScheme: 'dark',
  },
  colorSchemeLight: {
    colorScheme: 'light',
  },
  targetTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: uiColors.secondaryLabel,
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: appSpace[3],
  },
  presets: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: appSpace[1.5],
  },
  presetButton: {
    fontVariantNumeric: 'tabular-nums',
  },
  field: {
    display: 'flex',
    flexDirection: 'column',
    gap: appSpace[1.5],
  },
  fieldLabel: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 500,
    color: uiColors.secondaryLabel,
  },
  dateInput: {
    fontVariantNumeric: 'tabular-nums',
    '::-webkit-calendar-picker-indicator': {
      cursor: 'pointer',
      opacity: 0.78,
    },
  },
  countdownRow: {
    display: 'flex',
    alignItems: 'center',
    gap: appSpace[1.5],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: uiColors.secondaryLabel,
  },
  countdownIcon: {
    height: appSpace[3.5],
    width: appSpace[3.5],
    flexShrink: 0,
    color: uiColors.warning,
  },
  errorText: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: uiColors.destructive,
  },
  footer: {
    paddingBlockStart: appSpace[1],
  },
});
