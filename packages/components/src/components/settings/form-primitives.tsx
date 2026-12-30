import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, ChevronDown } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { withClassName } from '@/lib/stylex';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  corner,
  duration,
  ease,
  radius,
  space,
  text as uiText,
} from '@lody/ui/tokens/scales.stylex';
import { Collapsible } from '@lody/ui/collapsible';
import { Field as UiField } from '@lody/ui/field';
import { Textarea, type TextareaProps } from '@lody/ui/textarea';
import { settingsSurface as surface } from './surface';
import { settingsType as type } from './type.stylex';
import { SettingsInfo } from './settings-info';

const hasMessage = (value: ReactNode): boolean => value != null && value !== false && value !== '';

const styles = stylex.create({
  field: { display: 'flex', flexDirection: 'column', gap: space[1.5], minWidth: 0 },
  fieldStack: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  fieldChildren: { display: 'flex', flexDirection: 'column', gap: space[1.5], minWidth: 0 },
  fieldHead: { display: 'flex', alignItems: 'center', gap: space[1.5], minWidth: 0 },
  sectionHead: { display: 'flex', alignItems: 'center', gap: space[1], minWidth: 0 },
  fieldIcon: { display: 'inline-flex', color: colors.secondaryLabel },
  fieldHint: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
    transitionProperty: 'color',
    transitionDuration: '160ms',
    transitionTimingFunction: 'ease',
  },
  fieldHintOffset: { paddingTop: space[1.5] },
  fieldHintError: { color: colors.destructive },
  /**
   * Smooth, interruptible layout reveal for inline field errors: sits directly
   * below its control with 0px height when closed and glides open over 180ms
   * ease-out so surrounding controls and the dialog frame move smoothly together.
   */
  errorReveal: {
    display: 'grid',
    gridTemplateRows: '0fr',
    opacity: 0,
    transform: 'translateY(-3px)',
    transitionProperty: 'grid-template-rows, opacity, transform',
    transitionDuration: '140ms, 120ms, 140ms',
    transitionTimingFunction:
      'cubic-bezier(0.22, 1, 0.36, 1), ease, cubic-bezier(0.22, 1, 0.36, 1)',
    '@media (prefers-reduced-motion: reduce)': {
      transform: 'none',
      transitionDuration: '0ms',
    },
  },
  errorRevealOpen: {
    gridTemplateRows: '1fr',
    opacity: 1,
    transform: 'translateY(0)',
    transitionDuration: '180ms, 160ms, 180ms',
  },
  errorInner: { minHeight: 0, overflow: 'hidden' },
  errorText: {
    margin: 0,
    paddingTop: space[1.5],
    fontSize: uiText.footnoteSize,
    fontWeight: 400,
    lineHeight: uiText.footnoteLeading,
    color: colors.destructive,
  },
  /**
   * A message is a tint and a mark, never a box: the tone mixed into the
   * surface at the strength `@lody/ui` gives a message, no border around it.
   */
  message: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: uiText.footnoteSize,
    lineHeight: 1.375,
  },
  messageError: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.destructive} 10%)`,
    color: colors.destructive,
  },
  messageWarning: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.warning} 10%)`,
    color: colors.label,
  },
  mark: { flexShrink: 0, width: '14px', height: '14px', marginTop: '2px' },
  markError: { color: colors.destructive },
  markWarning: { color: colors.warning },
  messageBody: { minWidth: 0 },
  /** A collapsible section stands alone, so it carries the region fill itself. */
  collapsibleItem: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
  },
  collapsibleHead: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    minHeight: '36px',
    paddingInlineEnd: space[2],
  },
  collapsibleTrigger: {
    display: 'flex',
    flexGrow: 1,
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    height: '36px',
    margin: 0,
    paddingInlineStart: space[3],
    paddingInlineEnd: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: uiText.subheadlineSize,
    fontWeight: 500,
    lineHeight: type.leading,
    textAlign: 'start',
    color: colors.label,
    cursor: 'pointer',
    outlineStyle: 'none',
  },
  collapsibleTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  collapsibleCount: {
    marginInlineStart: 'auto',
    fontSize: uiText.footnoteSize,
    fontWeight: 400,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  collapsibleChevron: {
    flexShrink: 0,
    width: '12px',
    height: '12px',
    color: colors.tertiaryLabel,
    transitionProperty: 'transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  collapsibleChevronOpen: { transform: 'rotate(180deg)' },
  collapsibleBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingInline: space[3],
    paddingBottom: space[3],
  },
  collapsibleHint: {
    margin: 0,
    paddingBlock: space[1],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
});

/**
 * The shared grammar of the settings editors.
 *
 * Every settings form — MCP connection, Agent Role — is the same stack of
 * titled groups holding labelled fields, so the spacing and typography live
 * here once. A local copy per editor is how three dialogs that are supposed to
 * look like one surface drift apart one padding value at a time.
 */

/** Vertical stack pairing a control with its collapsible `FieldError` without extra gap. */
export const settingsFieldStack = styles.fieldStack;

export function FieldError({ id, message }: { id?: string; message?: ReactNode }) {
  const open = hasMessage(message);
  const [prevOpen, setPrevOpen] = useState(open);
  const [retained, setRetained] = useState<ReactNode>(open ? message : null);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setRetained(message);
  } else if (open && typeof message === 'string' && retained !== message) {
    setRetained(message);
  }
  useEffect(() => {
    if (open || retained == null) return undefined;
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      setRetained(null);
      return undefined;
    }
    const timer = window.setTimeout(() => setRetained(null), 170);
    return () => window.clearTimeout(timer);
  }, [open, retained]);

  const display = open ? message : retained;
  return (
    <div
      data-slot="field-error"
      data-open={open ? 'true' : 'false'}
      {...stylex.props(styles.errorReveal, open && styles.errorRevealOpen)}
      onTransitionEnd={(event) => {
        if (
          event.target === event.currentTarget &&
          event.propertyName === 'grid-template-rows' &&
          !open
        ) {
          setRetained(null);
        }
      }}
    >
      <div {...stylex.props(styles.errorInner)} inert={!open || undefined}>
        {display != null ? (
          <p
            id={open ? id : undefined}
            role={open ? 'alert' : undefined}
            aria-hidden={open ? undefined : true}
            {...stylex.props(styles.errorText)}
          >
            {display}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function Section({
  title,
  hint,
  info,
  children,
}: {
  title: string;
  hint?: string;
  info?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section {...stylex.props(surface.formGroup)}>
      <header>
        <div {...stylex.props(styles.sectionHead)}>
          <h3 {...stylex.props(surface.formGroupTitle)}>{title}</h3>
          {info != null ? <SettingsInfo label={title}>{info}</SettingsInfo> : null}
        </div>
        {hint ? <p {...stylex.props(surface.formGroupHint)}>{hint}</p> : null}
      </header>
      {children}
    </section>
  );
}

export function Field({
  htmlFor,
  labelId,
  label,
  hint,
  info,
  icon,
  error,
  errorId,
  children,
}: {
  /** Associates the label with a control that owns an id; omit for a group. */
  htmlFor?: string;
  /** Lets a group name itself by this label through `aria-labelledby`. */
  labelId?: string;
  label: string;
  hint?: ReactNode;
  info?: ReactNode;
  icon?: ReactNode;
  /** Inline validation message shown directly beneath the control, replacing any hint in place. */
  error?: ReactNode;
  /** Optional id for the rendered error element so the control can link `aria-describedby`. */
  errorId?: string;
  children: ReactNode;
}) {
  const hasError = hasMessage(error);
  const hasChildren = children != null && children !== false;
  return (
    <div {...stylex.props(styles.field)}>
      <div {...stylex.props(styles.fieldHead)}>
        {icon ? <span {...stylex.props(styles.fieldIcon)}>{icon}</span> : null}
        <UiField.Label id={labelId} htmlFor={htmlFor}>
          {label}
        </UiField.Label>
        {info != null ? <SettingsInfo label={label}>{info}</SettingsInfo> : null}
      </div>
      {hasChildren ? (
        <div {...stylex.props(styles.fieldStack)}>
          <div {...stylex.props(styles.fieldChildren)}>{children}</div>
          {hint ? (
            <p
              id={hasError ? errorId : undefined}
              role={hasError ? 'alert' : undefined}
              {...stylex.props(
                styles.fieldHint,
                styles.fieldHintOffset,
                hasError && styles.fieldHintError
              )}
            >
              {hasError ? error : hint}
            </p>
          ) : (
            <FieldError id={errorId} message={error} />
          )}
        </div>
      ) : hint ? (
        <p
          id={hasError ? errorId : undefined}
          role={hasError ? 'alert' : undefined}
          {...stylex.props(styles.fieldHint, hasError && styles.fieldHintError)}
        >
          {hasError ? error : hint}
        </p>
      ) : (
        <FieldError id={errorId} message={error} />
      )}
    </div>
  );
}

/**
 * A section that collapses to its title row.
 *
 * Long optional groups stay reachable without dominating the dialog: `count`
 * keeps the configured size visible while collapsed, and `action` sits in the
 * header outside the toggle so it stays clickable in either state.
 */
export function CollapsibleSection({
  title,
  count,
  children,
  disabled,
  disabledHint,
  defaultOpen,
  open: controlledOpen,
  onOpenChange,
  action,
}: {
  title: string;
  count?: number;
  children: ReactNode;
  disabled?: boolean;
  disabledHint?: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  action?: ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(!!defaultOpen);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  return (
    <div {...stylex.props(styles.collapsibleItem)}>
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <div {...stylex.props(styles.collapsibleHead)}>
          <Collapsible.Trigger
            render={<button type="button" {...stylex.props(styles.collapsibleTrigger)} />}
          >
            <span {...stylex.props(styles.collapsibleTitle)}>{title}</span>
            {typeof count === 'number' && count > 0 ? (
              <span {...stylex.props(styles.collapsibleCount)}>{count}</span>
            ) : null}
          </Collapsible.Trigger>
          {action}
          <ChevronDown
            aria-hidden="true"
            {...stylex.props(styles.collapsibleChevron, open && styles.collapsibleChevronOpen)}
          />
        </div>
        <Collapsible.Panel>
          <div {...stylex.props(styles.collapsibleBody)}>
            {disabled ? <p {...stylex.props(styles.collapsibleHint)}>{disabledHint}</p> : children}
          </div>
        </Collapsible.Panel>
      </Collapsible.Root>
    </div>
  );
}

/**
 * An inline message inside a settings editor.
 *
 * `error` blocks the save that is about to be attempted; `warning` states a
 * consequence the author should read before saving. Both carry the icon, so a
 * reader who cannot see the tint still gets the signal.
 */
export function FormMessage({
  tone,
  children,
  className,
}: {
  tone: 'error' | 'warning';
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      {...withClassName(
        stylex.props(
          styles.message,
          tone === 'error' ? styles.messageError : styles.messageWarning
        ),
        className
      )}
    >
      <AlertTriangle
        {...stylex.props(styles.mark, tone === 'error' ? styles.markError : styles.markWarning)}
        aria-hidden="true"
      />
      <div {...stylex.props(styles.messageBody)}>{children}</div>
    </div>
  );
}

/**
 * A one-line field that becomes as tall as the text put in it.
 *
 * Multi-line values are allowed but rare — a variable default is usually a few
 * words — so the field starts at a single row and grows with the content
 * instead of reserving space for lines nobody wrote. It scrolls once it reaches
 * `maxRows`, and never shows a resize handle: the height is the content's.
 */
export function AutoGrowTextarea({
  value,
  maxRows = 8,
  className,
  ...props
}: Omit<TextareaProps, 'rows' | 'value'> & { value: string; maxRows?: number }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const resize = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = 'auto';
    const computed = window.getComputedStyle(element);
    // A layout-less environment (jsdom) reports '' for these; a NaN height would
    // be written to the style attribute and silently dropped.
    const px = (style: string) => (Number.isFinite(parseFloat(style)) ? parseFloat(style) : 0);
    const lineHeight = px(computed.lineHeight) || 16;
    const paddingY = px(computed.paddingTop) + px(computed.paddingBottom);
    const borderY = px(computed.borderTopWidth) + px(computed.borderBottomWidth);
    const maxHeight = lineHeight * maxRows + paddingY + borderY;
    const content = element.scrollHeight + borderY;
    if (content <= 0) return;
    element.style.height = `${Math.min(content, maxHeight)}px`;
    element.style.overflowY = content > maxHeight ? 'auto' : 'hidden';
  }, [maxRows]);

  // Layout effect: a saved multi-line value must render at its full height,
  // not flash one row and then jump.
  useLayoutEffect(resize, [resize, value]);
  // Re-measure on width changes; wrapping is what decides the row count, and a
  // field inside a dialog can be measured before the dialog has its width.
  const lastWidth = useRef(-1);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    lastWidth.current = element.clientWidth;
    return observeResizeOnAnimationFrame(element, () => {
      if (element.clientWidth === lastWidth.current) return;
      lastWidth.current = element.clientWidth;
      resize();
    });
  }, [resize]);

  return (
    <Textarea ref={ref} rows={1} value={value} resize="none" className={className} {...props} />
  );
}
