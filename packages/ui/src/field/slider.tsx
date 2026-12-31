import { Slider as BaseSlider } from '@base-ui/react/slider';
import * as stylex from '@stylexjs/stylex';
import { forwardRef, type ComponentProps, type ReactNode } from 'react';
import { appendClassName } from '../internal/class-name';
import { corner, duration, ease, radius, space, text } from '../tokens/scales.stylex';
import { field } from './field.tokens.stylex';
import { well } from './well';

type BaseProps = ComponentProps<typeof BaseSlider.Root>;

/** A value worth naming on the scale; pressing its label moves the thumb there. */
export interface SliderMark {
  value: number;
  label: ReactNode;
}

export interface SliderProps extends Omit<
  BaseProps,
  | 'className'
  | 'style'
  | 'render'
  | 'children'
  | 'value'
  | 'defaultValue'
  | 'onValueChange'
  | 'onValueCommitted'
  | 'orientation'
  | 'largeStep'
  | 'minStepsBetweenValues'
  | 'thumbAlignment'
  | 'thumbCollisionBehavior'
> {
  value: number;
  onValueChange: (value: number) => void;
  /**
   * The only values a person can land on, ascending. Spacing them unevenly is
   * how a scale becomes non-linear: `value` is then a position on the track.
   * The caller may still hold a value between two stops, and the thumb shows it.
   */
  stops?: readonly number[];
  marks?: readonly SliderMark[];
  /** The value in words, for a screen reader. */
  getValueText?: (value: number) => string;
  className?: string;
}

const styles = stylex.create({
  root: { width: '100%', minWidth: 0 },
  // The padding keeps the thumb inside the box at both ends, and belongs to the
  // press target: pressing past an end means that end.
  control: {
    boxSizing: 'border-box',
    width: '100%',
    paddingInline: `calc(${field.sliderThumbSize} / 2)`,
    paddingBlockStart: space[2],
    cursor: 'pointer',
    touchAction: 'none',
    userSelect: 'none',
  },
  track: {
    width: '100%',
    height: field.sliderTrackHeight,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: field.background,
    boxShadow: field.well,
  },
  indicator: {
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: field.checkedFill,
    transitionProperty: { default: 'width', '@media (prefers-reduced-motion: reduce)': 'none' },
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  thumb: {
    width: field.sliderThumbSize,
    height: field.sliderThumbSize,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: field.thumb,
    backgroundImage: field.thumbSheen,
    boxShadow: {
      default: field.thumbShadow,
      ':focus-within': `0 0 0 ${field.ringWidth} ${field.ring}, ${field.thumbShadow}`,
    },
    // Stops are up to a few dozen px apart, so the thumb glides into one.
    transitionProperty: {
      default: 'inset-inline-start',
      '@media (prefers-reduced-motion: reduce)': 'none',
    },
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  ticks: { position: 'relative', height: space[4] },
  tick: {
    position: 'absolute',
    insetBlockStart: space[2],
    width: '1px',
    height: '4px',
    marginInlineStart: '-0.5px',
    backgroundColor: field.icon,
    opacity: 0.45,
  },
  tickMarked: { height: '8px', opacity: 1 },
  labels: {
    position: 'relative',
    height: field.labelLeading,
    marginInline: `calc(${field.sliderThumbSize} / 2)`,
  },
  // A zero-width anchor, so a label centres on its tick whatever its length.
  anchor: { position: 'absolute', display: 'flex', width: 0, justifyContent: 'center' },
  // The end labels stay inside the control instead of overhanging it.
  anchorStart: {
    justifyContent: 'flex-start',
    marginInlineStart: `calc(${field.sliderThumbSize} / -2)`,
  },
  anchorEnd: {
    justifyContent: 'flex-end',
    marginInlineStart: `calc(${field.sliderThumbSize} / 2)`,
  },
  label: {
    flexShrink: 0,
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    boxShadow: 'none',
    outlineStyle: 'none',
    fontFamily: 'inherit',
    fontSize: field.labelSize,
    lineHeight: field.labelLeading,
    fontWeight: 400,
    letterSpacing: text.controlTracking,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    color: { default: field.hint, ':hover:not(:disabled)': field.value },
    cursor: { default: 'pointer', ':disabled': 'default' },
  },
  labelCurrent: { color: field.value },
});

function nearest(stops: readonly number[], value: number): number {
  return stops.reduce((best, stop) =>
    Math.abs(stop - value) < Math.abs(best - value) ? stop : best
  );
}

/** The first of ascending `values` past `from` in a direction, else the end one. */
function next(values: readonly number[], from: number, direction: 1 | -1): number | undefined {
  return direction > 0
    ? (values.find((value) => value > from) ?? values.at(-1))
    : (values.filter((value) => value < from).at(-1) ?? values[0]);
}

/**
 * One value on a scale, dragged rather than typed. The track is the family's
 * well and what is behind the thumb is stored state, so it takes the accent.
 *
 * With `stops` a press or a drag lands on the nearest one, an arrow key moves
 * to the neighbouring one however far that is, and Page Up / Page Down move
 * between `marks`. A slider picks quickly rather than exactly: a surface that
 * needs any value puts an input beside it.
 */
export const Slider = forwardRef<HTMLDivElement, SliderProps>(function Slider(
  {
    value,
    onValueChange,
    stops,
    marks = [],
    getValueText,
    className,
    min = 0,
    max = 100,
    step = 1,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    'aria-describedby': ariaDescribedBy,
    ...rest
  },
  ref
) {
  const percent = (at: number) => `${((at - min) / (max - min)) * 100}%`;
  const marked = new Set(marks.map((mark) => mark.value));
  const ticks = stops ?? marks.map((mark) => mark.value);
  // Base UI walks keys by `step`; two steps tells a page key from an arrow.
  const largeStep = stops ? step * 2 : step * 10;
  const resolve = (raw: number, reason: string): number => {
    if (!stops?.length) return raw;
    if (reason !== 'keyboard' && reason !== 'input-change') return nearest(stops, raw);
    if (raw <= min) return stops[0]!;
    if (raw >= max) return stops.at(-1)!;
    const direction = raw > value ? 1 : -1;
    const paging = Math.abs(raw - value) > step * 1.5 && marks.length > 0;
    return next(paging ? marks.map((mark) => mark.value) : stops, value, direction) ?? value;
  };
  return (
    <BaseSlider.Root
      ref={ref}
      {...rest}
      aria-labelledby={ariaLabelledBy}
      min={min}
      max={max}
      step={step}
      largeStep={largeStep}
      value={value}
      onValueChange={(raw, details) => {
        const resolved = resolve(raw, details.reason);
        if (resolved !== value) onValueChange(resolved);
      }}
      className={(state) =>
        appendClassName(
          stylex.props(styles.root, state.disabled && well.dimmed).className,
          className
        )
      }
      render={(props, state) => (
        <div {...props}>
          <BaseSlider.Control {...stylex.props(styles.control)}>
            <BaseSlider.Track {...stylex.props(styles.track)}>
              <BaseSlider.Indicator {...stylex.props(styles.indicator)} />
              <BaseSlider.Thumb
                {...stylex.props(styles.thumb)}
                aria-label={ariaLabel}
                aria-describedby={ariaDescribedBy}
                getAriaValueText={
                  getValueText ? (_formatted, current) => getValueText(current) : undefined
                }
              />
            </BaseSlider.Track>
            {ticks.length > 0 ? (
              <div aria-hidden="true" {...stylex.props(styles.ticks)}>
                {ticks.map((at) => (
                  <span
                    key={at}
                    {...stylex.props(styles.tick, marked.has(at) && styles.tickMarked)}
                    style={{ insetInlineStart: percent(at) }}
                  />
                ))}
              </div>
            ) : null}
          </BaseSlider.Control>
          {marks.length > 0 ? (
            <div {...stylex.props(styles.labels)}>
              {marks.map((mark) => (
                <span
                  key={mark.value}
                  {...stylex.props(
                    styles.anchor,
                    mark.value <= min && styles.anchorStart,
                    mark.value >= max && styles.anchorEnd
                  )}
                  style={{ insetInlineStart: percent(mark.value) }}
                >
                  {/* Out of the tab order: the thumb already reaches every mark. */}
                  <button
                    type="button"
                    tabIndex={-1}
                    disabled={state.disabled}
                    onClick={() => {
                      if (mark.value !== value) onValueChange(mark.value);
                    }}
                    {...stylex.props(styles.label, mark.value === value && styles.labelCurrent)}
                  >
                    {mark.label}
                  </button>
                </span>
              ))}
            </div>
          ) : null}
        </div>
      )}
    />
  );
});
