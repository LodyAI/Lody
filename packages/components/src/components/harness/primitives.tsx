/*
 * Small building blocks shared by every harness panel. The design draws these
 * itself; the styles are `parts.ts` and the tokens are the sheet's own, so a
 * row, a tag or a mark looks the same wherever it appears.
 *
 * The product's actions, keys, switches, spinners and inputs are the design
 * system's: a control it already owns is not redrawn here.
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import * as stylex from '@stylexjs/stylex';
import { motion, useReducedMotion } from 'framer-motion';
import { AlertCircle, Info } from 'lucide-react';
import { SorbetProviderIcon, sorbetProviderTint } from '../settings/sorbet-provider-icon';
import {
  Button as AtomButton,
  Kbd as AtomKbd,
  Spinner as AtomSpinner,
  Switch as AtomSwitch,
  type ButtonProps as AtomButtonProps,
} from '@lody/ui';

import type { DeviceKind, DeviceStatus, Provider } from './catalog';
import { parts } from './parts';

export const spring = { type: 'spring', stiffness: 420, damping: 34, mass: 0.8 } as const;
export const soft = { type: 'spring', stiffness: 260, damping: 30 } as const;

/**
 * The actions are the product's own button: the sheet owns its layout, spacing
 * and material, but a control the design system already has is not redrawn.
 */
type ButtonProps = Omit<AtomButtonProps, 'variant' | 'size'> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'accent' | 'danger';
  size?: 'sm' | 'md' | 'lg';
};

const BUTTON_VARIANT = {
  primary: 'primary',
  secondary: 'secondary',
  ghost: 'ghost',
  accent: 'primary',
  danger: 'destructive',
} as const;

const BUTTON_SIZE = { sm: 'small', md: 'medium', lg: 'large' } as const;

export function Button({ variant = 'secondary', size = 'md', ...rest }: ButtonProps) {
  return (
    <AtomButton
      variant={BUTTON_VARIANT[variant]}
      size={BUTTON_SIZE[size]}
      {...(rest as AtomButtonProps)}
    />
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <AtomKbd>{children}</AtomKbd>;
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <span onClick={(event) => event.stopPropagation()}>
      <AtomSwitch
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onChange(next)}
      />
    </span>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  size = 'md',
  disabled = false,
}: {
  /** `null` selects nothing: no option is checked and the thumb hides. */
  value: T | null;
  options: { id: T; label: ReactNode }[];
  onChange: (next: T) => void;
  label: string;
  size?: 'sm' | 'md';
  disabled?: boolean;
}) {
  const { containerRef, register, box, animate } = useSlidingSelection(value);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = options.findIndex((option) => option.id === value);
  const tabbableIndex = activeIndex >= 0 ? activeIndex : 0;

  const moveSelection = (nextIndex: number) => {
    if (disabled || options.length === 0) return;
    const bounded = ((nextIndex % options.length) + options.length) % options.length;
    const target = options[bounded];
    if (!target) return;
    onChange(target.id);
    buttonRefs.current[bounded]?.focus();
  };

  const handleKeyDown = (index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      moveSelection(index + 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveSelection(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      moveSelection(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      moveSelection(options.length - 1);
    }
  };

  return (
    <div
      ref={containerRef}
      {...stylex.props(parts.seg, disabled && parts.segDisabled)}
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
    >
      {/* A control that cannot be changed still shows what it holds: hiding
          the thumb on `disabled` blinked the selection away for the length of
          every save that disabled this control. */}
      <SelectionIndicator box={box} animate={animate} variant="thumb" radius={6} />
      {options.map((option, index) => {
        const active = option.id === value;
        const setButtonRef = register(option.id);
        return (
          <button
            key={option.id}
            ref={(node) => {
              buttonRefs.current[index] = node;
              setButtonRef(node);
            }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={!disabled && index === tabbableIndex ? 0 : -1}
            disabled={disabled}
            {...stylex.props(
              parts.segItem,
              size === 'sm' && parts.segItemSm,
              active && parts.segItemActive
            )}
            onKeyDown={(event) => handleKeyDown(index, event)}
            onClick={() => onChange(option.id)}
          >
            <span {...stylex.props(parts.segLabel)}>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The measured box the indicator is drawn at, and whether it got there by
 * travelling.
 *
 * `travels` is decided while measuring, against the box that was drawn before
 * it: a first placement, or one after the box was hidden, sets instantly
 * instead of flying in from the corner. Deciding it here — rather than from the
 * selection in a later effect — is what keeps a selection change animated:
 * that effect ran before the re-render carrying the new box and marked the
 * change settled, so Framer was handed `duration: 0` for the one box it was
 * supposed to travel to.
 */
interface PlacedBox {
  x: number;
  y: number;
  width: number;
  height: number;
  travels: boolean;
}

/**
 * A group's selection indicator.
 *
 * The indicator belongs to the *container*, not to the selected item: one
 * absolutely-positioned layer that measures the active item and travels there.
 * A shared-layout element would be re-parented into each item instead, which
 * puts it inside that item's stacking context and clipping box — the reason a
 * ring could disappear under its neighbours when the selection moved backwards.
 */
export function useSlidingSelection(active: string | null) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const itemsRef = useRef(new Map<string, HTMLElement>());
  const [placed, setPlaced] = useState<PlacedBox | null>(null);

  const measure = useCallback(() => {
    const container = containerRef.current;
    const item = active ? itemsRef.current.get(active) : null;
    if (!container || !item) {
      setPlaced((previous) => (previous === null ? previous : null));
      return;
    }
    const outer = container.getBoundingClientRect();
    const inner = item.getBoundingClientRect();
    const next = {
      x: Math.round((inner.left - outer.left) * 2) / 2,
      y: Math.round((inner.top - outer.top) * 2) / 2,
      width: Math.round(inner.width * 2) / 2,
      height: Math.round(inner.height * 2) / 2,
    };
    setPlaced((previous) =>
      previous &&
      previous.x === next.x &&
      previous.y === next.y &&
      previous.width === next.width &&
      previous.height === next.height
        ? previous
        : { ...next, travels: previous !== null }
    );
  }, [active]);

  useLayoutEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    if (containerRef.current) observer.observe(containerRef.current);
    for (const item of itemsRef.current.values()) observer.observe(item);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [active, measure]);

  const register = useCallback(
    (id: string) => (element: HTMLElement | null) => {
      if (element) itemsRef.current.set(id, element);
      else itemsRef.current.delete(id);
    },
    []
  );

  return { containerRef, register, box: placed, animate: placed?.travels ?? false };
}

export function SelectionIndicator({
  box,
  animate = true,
  variant = 'pill',
  radius,
}: {
  box: { x: number; y: number; width: number; height: number } | null;
  animate?: boolean;
  /**
   * `pill` is a tab's selection: a tint on the page. `thumb` is a segmented
   * control's: a raised chip on a sunken track. `ring` is a card's: accent.
   */
  variant?: 'pill' | 'thumb' | 'ring';
  radius?: number | string;
}) {
  const reducedMotion = useReducedMotion();
  return (
    <motion.span
      {...stylex.props(
        variant === 'ring' ? parts.ring : variant === 'thumb' ? parts.thumb : parts.pill
      )}
      aria-hidden="true"
      initial={false}
      animate={
        box
          ? { x: box.x, y: box.y, width: box.width, height: box.height, opacity: 1 }
          : { opacity: 0 }
      }
      transition={
        !animate || reducedMotion
          ? { duration: 0 }
          : { type: 'spring', stiffness: 520, damping: 42, mass: 0.7 }
      }
      style={{ borderRadius: radius }}
    />
  );
}

export function StatusDot({ status }: { status: DeviceStatus | 'live' }) {
  return (
    <span
      aria-hidden="true"
      {...stylex.props(
        parts.dot,
        status === 'online'
          ? parts.dotOnline
          : status === 'idle'
            ? parts.dotIdle
            : status === 'live'
              ? parts.dotLive
              : null
      )}
    />
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  // The atom sizes itself by step; the sheet only ever asked for two of them.
  return <AtomSpinner size={size >= 16 ? 'medium' : 'small'} />;
}

/** A check that draws itself in; used for every "done" moment. */
export function DrawnCheck({ size = 14 }: { size?: number }) {
  const reducedMotion = useReducedMotion();
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <motion.path
        d="M3.5 8.5l3 3 6-7"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={reducedMotion ? false : { pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={
          reducedMotion
            ? { duration: 0 }
            : { duration: 0.35, ease: [0.65, 0, 0.35, 1], delay: 0.05 }
        }
      />
    </svg>
  );
}

/**
 * The provider's own mark where the product has one — the same glyph the agent
 * picker and every session avatar draw — and the tinted letter for a provider
 * that has none (a custom endpoint, a local runtime).
 */
export function ProviderMark({
  provider,
  size = 28,
}: {
  provider: Pick<Provider, 'id' | 'name' | 'mark' | 'tint'>;
  size?: number;
}) {
  const glyph = stylex.props(parts.markGlyph);
  return (
    <span
      aria-hidden="true"
      {...stylex.props(parts.mark)}
      style={{
        width: size,
        height: size,
        fontSize: size * 0.44,
        ['--tint' as string]: sorbetProviderTint(provider.id) ?? provider.tint,
      }}
    >
      <SorbetProviderIcon
        providerId={provider.id}
        className={glyph.className}
        fallback={provider.mark}
      />
    </span>
  );
}

/** Line drawings of each device kind, drawn on a 48-unit grid. */
export function DeviceGlyph({ kind, size = 20 }: { kind: DeviceKind; size?: number }) {
  const common = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2.4,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  const fill = stylex.props(parts.glyphFill).className;
  return (
    <svg
      {...stylex.props(parts.glyph)}
      width={size}
      height={size}
      viewBox="0 0 48 48"
      aria-hidden="true"
    >
      {kind === 'laptop' && (
        <>
          <rect x="9" y="11" width="30" height="20" rx="3" className={fill} {...common} />
          <path d="M5 36h38l-2.5 3.5h-33z" className={fill} {...common} />
          <path d="M21 34.5h6" {...common} />
        </>
      )}
      {kind === 'desktop' && (
        <>
          <rect x="7" y="9" width="34" height="23" rx="3" className={fill} {...common} />
          <path d="M20 32l-1.5 6h11L28 32M16 38.5h16" {...common} />
        </>
      )}
      {kind === 'server' && (
        <>
          <rect x="8" y="9" width="32" height="12" rx="3" className={fill} {...common} />
          <rect x="8" y="27" width="32" height="12" rx="3" className={fill} {...common} />
          <path d="M14 15h6M14 33h6" {...common} />
          <circle cx="33" cy="15" r="1.2" fill="currentColor" />
          <circle cx="33" cy="33" r="1.2" fill="currentColor" />
        </>
      )}
      {kind === 'cloud' && (
        <path
          d="M14.5 36.5h20a8 8 0 0 0 1-15.9 11 11 0 0 0-21.2 2.6A6.7 6.7 0 0 0 14.5 36.5z"
          className={fill}
          {...common}
        />
      )}
    </svg>
  );
}

/** Label + hint on the left, control on the right. */
export function Row({
  title,
  hint,
  children,
  badge,
}: {
  title: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <div {...stylex.props(parts.row)}>
      <div {...stylex.props(parts.rowText)}>
        <div {...stylex.props(parts.rowTitle)}>
          {title}
          {badge}
        </div>
        {hint ? <div {...stylex.props(parts.rowHint)}>{hint}</div> : null}
      </div>
      <div {...stylex.props(parts.rowControl)}>{children}</div>
    </div>
  );
}

/**
 * Machined inline status banner for read-only mirrors, unreachability, loading
 * notes, and recoverable errors — replacing raw unstyled paragraphs.
 */
export function NoticeBanner({
  tone = 'neutral',
  title,
  icon,
  action,
  role = 'status',
  sticky = false,
  children,
}: {
  tone?: 'neutral' | 'info' | 'warning' | 'danger';
  title?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  role?: 'status' | 'alert';
  sticky?: boolean;
  children: ReactNode;
}) {
  const defaultIcon =
    tone === 'danger' || tone === 'warning' ? <AlertCircle size={14} /> : <Info size={14} />;
  return (
    <div
      role={role}
      data-sticky={sticky ? 'true' : undefined}
      {...stylex.props(
        parts.notice,
        tone === 'info' && parts.noticeInfo,
        tone === 'warning' && parts.noticeWarning,
        tone === 'danger' && parts.noticeDanger,
        sticky && parts.noticeSticky
      )}
    >
      <div {...stylex.props(parts.noticeLead)}>
        <span {...stylex.props(parts.noticeIcon)} aria-hidden="true">
          {icon ?? defaultIcon}
        </span>
        <div {...stylex.props(parts.noticeBody)}>
          {title ? <strong {...stylex.props(parts.noticeTitle)}>{title}</strong> : null}
          {children}
        </div>
      </div>
      {action ? <div {...stylex.props(parts.noticeAction)}>{action}</div> : null}
    </div>
  );
}

/**
 * Calm architectural loading rows preserving exact list geometry while a cold
 * remote machine read settles, preventing layout jumps and double loading text.
 */
export function SkeletonRows({ count = 3, label }: { count?: number; label?: ReactNode }) {
  const reducedMotion = useReducedMotion();
  return (
    <div {...stylex.props(parts.skeletonWrap)} role="status" aria-busy="true">
      {label ? (
        <div {...stylex.props(parts.skeletonCaption)}>
          <Spinner size={12} />
          <span>{label}</span>
        </div>
      ) : null}
      <motion.div
        {...stylex.props(parts.rows)}
        animate={reducedMotion ? undefined : { opacity: [0.58, 0.92, 0.58] }}
        transition={
          reducedMotion ? undefined : { duration: 1.8, repeat: Infinity, ease: 'easeInOut' }
        }
      >
        {Array.from({ length: count }, (_, index) => (
          <div key={index} {...stylex.props(parts.skeletonRow, index > 0 && parts.listRuled)}>
            <span {...stylex.props(parts.skeletonMark)} aria-hidden="true" />
            <div {...stylex.props(parts.skeletonLines)} aria-hidden="true">
              <span {...stylex.props(parts.skeletonTitle)} />
              <span {...stylex.props(parts.skeletonSub)} />
            </div>
            <span {...stylex.props(parts.skeletonPill)} aria-hidden="true" />
          </div>
        ))}
      </motion.div>
    </div>
  );
}
