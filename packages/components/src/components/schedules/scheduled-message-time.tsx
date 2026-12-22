import { space } from '@lody/ui/tokens/scales.stylex';
import { useId, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { NumberField } from '@lody/ui/number-field';
import { Select } from '@lody/ui/select';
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
  delay: { display: 'flex', flexDirection: 'column', gap: space[1] },
  readout: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    columnGap: space[3],
    fontVariantNumeric: 'tabular-nums',
  },
  readoutDelay: { color: colors.label, fontSize: '1.2em', fontWeight: 500 },
  readoutInstant: { color: colors.secondaryLabel, fontSize: '0.9em' },
  field: { display: 'flex', flexDirection: 'column', gap: space[1.5] },
  fieldLabel: {
    display: 'flex',
    justifyContent: 'space-between',
    gap: space[3],
    fontSize: '0.9em',
  },
  zone: { color: colors.secondaryLabel },
  row: {
    display: 'flex',
    minHeight: space[8],
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    fontSize: '0.9em',
  },
  interval: { display: 'flex', alignItems: 'center', gap: space[2] },
  // Both widths are stated here: a select trigger fills its parent, which would
  // otherwise squeeze the number out of its own box.
  count: { width: '6.5rem', flexShrink: 0 },
  unit: { width: '6.5rem', flexShrink: 0 },
  // The browser draws the calendar icon and its popup, and reads the OS scheme
  // from <body> rather than the theme chosen in the app.
  lightControl: { colorScheme: 'light' },
  darkControl: { colorScheme: 'dark' },
  repeat: { display: 'flex', flexDirection: 'column', gap: space[2] },
  hint: { color: colors.secondaryLabel, fontSize: '0.85em', lineHeight: 1.45, margin: 0 },
  warning: { color: colors.warning, fontSize: '0.85em', lineHeight: 1.45, margin: 0 },
  error: { color: colors.label, fontSize: '0.85em', margin: 0 },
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
  const repeatId = useId();
  const theme = useResolvedTheme();
  const [typed, setTyped] = useState<string | null>(null);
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
          <span {...stylex.props(styles.readoutInstant)}>{instantLabel}</span>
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
      <label {...stylex.props(styles.field)}>
        <span {...stylex.props(styles.fieldLabel)}>
          {t('scheduledMessage.dateAndTime')}
          <span {...stylex.props(styles.zone)}>{timeZone}</span>
        </span>
        <Input
          type="datetime-local"
          className={
            stylex.props(theme === 'dark' ? styles.darkControl : styles.lightControl).className
          }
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
      </label>
      {invalid ? (
        <p role="alert" {...stylex.props(styles.error)}>
          {t('scheduledMessage.futureTime')}
        </p>
      ) : null}
      {onRepeatChange ? (
        <div {...stylex.props(styles.repeat)}>
          <div {...stylex.props(styles.row)}>
            <label htmlFor={repeatId}>{t('schedules.repeat.label', 'Repeat')}</label>
            <Switch
              id={repeatId}
              checked={!!repeat}
              disabled={disabled}
              onCheckedChange={(on) => onRepeatChange(on ? DEFAULT_REPEAT : undefined)}
            />
          </div>
          {repeat ? (
            <>
              <div {...stylex.props(styles.row)}>
                <span>{t('schedules.repeat.every', 'Every')}</span>
                <div {...stylex.props(styles.interval)}>
                  <NumberField.Root
                    className={stylex.props(styles.count).className}
                    value={repeat.every}
                    min={1}
                    max={REPEAT_EVERY_MAX}
                    disabled={disabled}
                    onValueChange={(every) => {
                      // An emptied field is not a choice; the last number stays.
                      if (every !== null && Number.isInteger(every) && every >= 1)
                        onRepeatChange({ ...repeat, every });
                    }}
                  >
                    <NumberField.Group size="small">
                      <NumberField.Input aria-label={t('scheduledMessage.repeatCount')} />
                      <NumberField.Decrement aria-label={t('scheduledMessage.repeatDecrease')} />
                      <NumberField.Increment aria-label={t('scheduledMessage.repeatIncrease')} />
                    </NumberField.Group>
                  </NumberField.Root>
                  <div {...stylex.props(styles.unit)}>
                    <Select.Root
                      value={repeat.unit}
                      disabled={disabled}
                      items={REPEAT_UNITS.map((unit) => ({ value: unit, label: unitLabels[unit] }))}
                      onValueChange={(unit) => {
                        const next = REPEAT_UNITS.find((entry) => entry === unit);
                        if (next) onRepeatChange({ ...repeat, unit: next });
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
              {invalid ? null : (
                <p {...stylex.props(styles.hint)}>
                  {t('scheduledMessage.repeatSummary', {
                    time: instantLabel,
                    duration: describeDuration(repeat.every, repeat.unit, t),
                  })}
                </p>
              )}
              {targetIsCloudMachine &&
              repeatIntervalMs(repeat) < CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS ? (
                <p role="note" {...stylex.props(styles.warning)}>
                  {t('schedules.cloudMachineShortIntervalHint')}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
      <p {...stylex.props(styles.hint)}>{t('scheduledMessage.machineHint')}</p>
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
            <Button variant="ghost" onClick={onRemoveTime}>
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
