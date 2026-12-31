import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useId, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Collapsible } from '@lody/ui/collapsible';
import { Input } from '@lody/ui/input';
import { NumberField } from '@lody/ui/number-field';
import { Select } from '@lody/ui/select';
import { Separator } from '@lody/ui/separator';
import { Slider } from '@lody/ui/slider';
import { Switch } from '@lody/ui/switch';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { useResolvedTheme } from '@/theme-provider';
import { Dialog } from '@/ui/dialog';
import { CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS } from '@/hooks/use-cloud-machine-schedule-alarms';
import { getServerNow, instantToZonedLocalInput, zonedLocalInputToInstant } from '@lody/shared';
import {
  DELAY_MARKS,
  DELAY_SCALE_MAX,
  DELAY_STOPS,
  delayParts,
  delayPosition,
  delayStopAt,
  delayStopInstant,
  type DelayStop,
} from './schedule-delay-scale';
import { describeDuration, formatInstantWithWeekday } from './schedule-format';
import {
  DEFAULT_REPEAT,
  REPEAT_EVERY_MAX,
  REPEAT_UNITS,
  repeatIntervalMs,
  type RepeatUnit,
  type ScheduledRepeat,
  type ScheduledSendTime,
} from './scheduled-message-repeat';

const styles = stylex.create({
  fields: { display: 'flex', flexDirection: 'column', gap: space[4] },
  delay: { display: 'flex', flexDirection: 'column', gap: space[1.5] },
  readout: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    columnGap: space[3],
    rowGap: space[1],
    fontVariantNumeric: 'tabular-nums',
  },
  readoutDelay: {
    color: colors.label,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 500,
    letterSpacing: text.headingTracking,
  },
  readoutInstant: {
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  rows: { display: 'flex', flexDirection: 'column', gap: space[3] },
  fieldRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: space[3],
    rowGap: space[1.5],
  },
  fieldMeta: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    cursor: 'pointer',
  },
  rowLabel: {
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 400,
    cursor: 'pointer',
  },
  subLabel: {
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 400,
  },
  zone: {
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
  },
  dateInput: {
    width: 'auto',
    maxWidth: '100%',
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
  },
  row: {
    display: 'flex',
    minHeight: '28px',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
  },
  interval: { display: 'flex', alignItems: 'center', gap: space[2] },
  // Both widths are stated here: a select trigger fills its parent, which would
  // otherwise squeeze the number out of its own box.
  count: { width: '5.25rem', flexShrink: 0 },
  numeric: { fontVariantNumeric: 'tabular-nums' },
  unit: { width: '6.5rem', flexShrink: 0 },
  // The browser draws the calendar icon and its popup, and reads the OS scheme
  // from <body> rather than the theme chosen in the app.
  lightControl: { colorScheme: 'light' },
  darkControl: { colorScheme: 'dark' },
  repeat: { display: 'flex', flexDirection: 'column' },
  repeatDetails: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingTop: space[2],
  },
  warning: {
    color: colors.warning,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    margin: 0,
  },
  error: {
    color: colors.destructive,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    margin: 0,
  },
  removeAction: {
    marginInlineStart: { default: `calc(${space[3]} * -1)`, '@media (max-width: 480px)': 0 },
    marginInlineEnd: { default: 'auto', '@media (max-width: 480px)': 0 },
  },
});

const STOP_POSITIONS = DELAY_STOPS.map((stop) => stop.position);

/**
 * When a message goes out: a slider for "how long from now", an exact field
 * beside it, and, where the caller can store one, an interval to repeat at.
 *
 * The slider offers ten-minute steps, then whole hours, then days up to a week. Anything else is
 * typed or picked from the field's calendar, and the thumb follows it.
 */
export function ScheduledMessageTimeFields({
  at,
  onChange,
  timeZone,
  disabled = false,
  now,
  repeat,
  onRepeatChange,
  targetIsCloudMachine = false,
}: {
  at: string | null;
  onChange: (at: string) => void;
  timeZone: string;
  disabled?: boolean;
  /** Fixed clock for stories and tests; live otherwise. */
  now?: number;
  repeat?: ScheduledRepeat;
  /** Omitted when the message can only be sent once: there is no Repeat then. */
  onRepeatChange?: (repeat: ScheduledRepeat | undefined) => void;
  targetIsCloudMachine?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const dateInputId = useId();
  const repeatId = useId();
  const theme = useResolvedTheme();
  const [typed, setTyped] = useState<string | null>(null);
  const [lastRepeat, setLastRepeat] = useState<ScheduledRepeat>(repeat ?? DEFAULT_REPEAT);
  const shownRepeat = repeat ?? lastRepeat;
  if (repeat && (repeat.every !== lastRepeat.every || repeat.unit !== lastRepeat.unit)) {
    setLastRepeat(repeat);
  }
  // "3 days later" is counted from the last choice, not from each render, so it
  // does not decay to "2 days 23 hours" while the dialog is open.
  const [anchor, setAnchor] = useState(() => now ?? getServerNow());
  const current = now ?? getServerNow();
  const instant = at ? Date.parse(at) : NaN;
  const invalid = !Number.isFinite(instant) || instant <= current;
  const local =
    typed ??
    instantToZonedLocalInput(Number.isFinite(instant) ? instant : anchor + 3600_000, timeZone);

  const stopLabel = ({ unit, count }: Pick<DelayStop, 'unit' | 'count'>) =>
    unit === 'days' && count === 7
      ? describeDuration(1, 'weeks', t)
      : describeDuration(count, unit, t);
  const describeDelay = (target: number) => {
    const stop = delayStopAt(target, anchor, timeZone);
    if (stop?.unit === 'days' && stop.count === 1) return t('scheduledMessage.tomorrow');
    return t('scheduledMessage.fromNow', {
      duration: stop
        ? stopLabel(stop)
        : delayParts(target - anchor)
            .map((part) => describeDuration(part.count, part.unit, t))
            .join(' '),
    });
  };
  const readout = invalid ? t('scheduledMessage.pickTime') : describeDelay(instant);
  const instantLabel = invalid
    ? ''
    : formatInstantWithWeekday(instant, timeZone, anchor, i18n.language);

  const unitLabels: Record<RepeatUnit, string> = {
    minutes: t('schedules.repeat.unitMinutes', 'minutes'),
    hours: t('schedules.repeat.unitHours', 'hours'),
    days: t('schedules.repeat.unitDays', 'days'),
    weeks: t('schedules.repeat.unitWeeks', 'weeks'),
  };

  return (
    <div {...stylex.props(styles.fields)}>
      <div {...stylex.props(styles.delay)}>
        <div {...stylex.props(styles.readout)}>
          <span {...stylex.props(styles.readoutDelay)}>{readout}</span>
          {instantLabel ? (
            <span {...stylex.props(styles.readoutInstant)}>{instantLabel}</span>
          ) : null}
        </div>
        <Slider
          aria-label={t('scheduledMessage.sendAfter')}
          min={0}
          max={DELAY_SCALE_MAX}
          disabled={disabled}
          stops={STOP_POSITIONS}
          marks={DELAY_MARKS.map((stop) => ({
            value: stop.position,
            label:
              // Spelled out, it runs into the next label in a narrow window.
              stop.unit === 'minutes'
                ? t('scheduledMessage.minutesMark', { minutes: stop.count })
                : stopLabel(stop),
          }))}
          value={delayPosition(instant, anchor, timeZone)}
          getValueText={() => (invalid ? readout : `${readout}, ${instantLabel}`)}
          onValueChange={(position) => {
            const stop = DELAY_STOPS.find((entry) => entry.position === position);
            if (!stop) return;
            const chosenAt = now ?? getServerNow();
            setAnchor(chosenAt);
            setTyped(null);
            onChange(new Date(delayStopInstant(stop, chosenAt, timeZone)).toISOString());
          }}
        />
      </div>
      <Separator />
      <div {...stylex.props(styles.rows)}>
        <div {...stylex.props(styles.fieldRow)}>
          <label htmlFor={dateInputId} {...stylex.props(styles.fieldMeta)}>
            <span {...stylex.props(styles.rowLabel)}>{t('scheduledMessage.dateAndTime')}</span>
            <span {...stylex.props(styles.zone)}>{timeZone}</span>
          </label>
          <Input
            id={dateInputId}
            type="datetime-local"
            size="small"
            xstyle={[styles.dateInput, theme === 'dark' ? styles.darkControl : styles.lightControl]}
            value={local}
            disabled={disabled}
            aria-invalid={invalid}
            onBlur={() => {
              if (Number.isFinite(instant)) setTyped(null);
            }}
            onChange={(event) => {
              setTyped(event.target.value);
              setAnchor(now ?? getServerNow());
              const next = zonedLocalInputToInstant(event.target.value, timeZone);
              onChange(next === null ? '' : new Date(next).toISOString());
            }}
          />
        </div>
        {invalid ? (
          <p role="alert" {...stylex.props(styles.error)}>
            {t('scheduledMessage.futureTime')}
          </p>
        ) : null}
        {onRepeatChange ? (
          <Collapsible.Root open={!!repeat} {...stylex.props(styles.repeat)}>
            <div {...stylex.props(styles.row)}>
              <label htmlFor={repeatId} {...stylex.props(styles.rowLabel)}>
                {t('schedules.repeat.label', 'Repeat')}
              </label>
              <Switch
                id={repeatId}
                checked={!!repeat}
                disabled={disabled}
                onCheckedChange={(on) => onRepeatChange(on ? lastRepeat : undefined)}
              />
            </div>
            <Collapsible.Panel>
              <div {...stylex.props(styles.repeatDetails)}>
                <div {...stylex.props(styles.row)}>
                  <span {...stylex.props(styles.subLabel)}>
                    {t('schedules.repeat.every', 'Every')}
                  </span>
                  <div {...stylex.props(styles.interval)}>
                    <NumberField.Root
                      className={stylex.props(styles.count).className}
                      value={shownRepeat.every}
                      min={1}
                      max={REPEAT_EVERY_MAX}
                      disabled={disabled || !repeat}
                      onValueChange={(every) => {
                        // An emptied field is not a choice; the last number stays.
                        if (every !== null && Number.isInteger(every) && every >= 1)
                          onRepeatChange({ ...shownRepeat, every });
                      }}
                    >
                      <NumberField.Group size="small">
                        <NumberField.Input
                          className={stylex.props(styles.numeric).className}
                          aria-label={t('scheduledMessage.repeatCount')}
                        />
                        <NumberField.Decrement aria-label={t('scheduledMessage.repeatDecrease')} />
                        <NumberField.Increment aria-label={t('scheduledMessage.repeatIncrease')} />
                      </NumberField.Group>
                    </NumberField.Root>
                    <div {...stylex.props(styles.unit)}>
                      <Select.Root
                        value={shownRepeat.unit}
                        disabled={disabled || !repeat}
                        items={REPEAT_UNITS.map((unit) => ({
                          value: unit,
                          label: unitLabels[unit],
                        }))}
                        onValueChange={(unit) => {
                          const next = REPEAT_UNITS.find((entry) => entry === unit);
                          if (next) onRepeatChange({ ...shownRepeat, unit: next });
                        }}
                      >
                        <Select.Trigger size="small" aria-label={t('scheduledMessage.repeatUnit')}>
                          <Select.Value />
                        </Select.Trigger>
                        <Select.Content>
                          {REPEAT_UNITS.map((unit) => (
                            <Select.Item key={unit} value={unit}>
                              {unitLabels[unit]}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                    </div>
                  </div>
                </div>
                {targetIsCloudMachine &&
                repeat &&
                repeatIntervalMs(repeat) < CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS ? (
                  <p role="note" {...stylex.props(styles.warning)}>
                    {t('schedules.cloudMachineShortIntervalHint')}
                  </p>
                ) : null}
              </div>
            </Collapsible.Panel>
          </Collapsible.Root>
        ) : null}
      </div>
    </div>
  );
}

export function ScheduledMessageTimeDialog({
  at,
  repeat: initialRepeat,
  allowRepeat = false,
  timeZone,
  onApply,
  onClose,
  finalFocus,
  onRemoveTime,
  now,
  targetIsCloudMachine,
}: {
  at: string | null;
  repeat?: ScheduledRepeat;
  /** A message already reserved is sent once; only a new one can repeat. */
  allowRepeat?: boolean;
  timeZone: string;
  onApply: (time: ScheduledSendTime) => void;
  onClose: () => void;
  finalFocus?: RefObject<HTMLElement | null> | false;
  onRemoveTime?: () => void;
  now?: number;
  targetIsCloudMachine?: boolean;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(
    () => at ?? new Date((now ?? getServerNow()) + 3600_000).toISOString()
  );
  const [repeat, setRepeat] = useState(allowRepeat ? initialRepeat : undefined);
  const instant = Date.parse(value);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Content width={420} finalFocus={finalFocus}>
        <Dialog.Header>
          <Dialog.Title>{t('scheduledMessage.title')}</Dialog.Title>
        </Dialog.Header>
        <ScheduledMessageTimeFields
          at={value}
          timeZone={timeZone}
          onChange={setValue}
          now={now}
          repeat={repeat}
          onRepeatChange={allowRepeat ? setRepeat : undefined}
          targetIsCloudMachine={targetIsCloudMachine}
        />
        <Dialog.Footer>
          {onRemoveTime ? (
            <Button variant="ghost" xstyle={styles.removeAction} onClick={onRemoveTime}>
              {t('scheduledMessage.removeTime')}
            </Button>
          ) : null}
          <Button variant="secondary" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            disabled={!Number.isFinite(instant) || instant <= (now ?? getServerNow())}
            onClick={() => onApply({ at: value, ...(repeat ? { repeat } : {}) })}
          >
            {t('scheduledMessage.apply')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
