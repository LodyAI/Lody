import * as React from 'react';
import { flushSync } from 'react-dom';

/**
 * Deferred mounting for interaction-only overlays inside long lists.
 *
 * A conversation row carries a handful of tooltips, popovers and context menus
 * that only matter on hover, focus or click, yet each closed one still mounts
 * its Base UI root and parts with the row. Inside an unarmed boundary the
 * `Tooltip`, `Popover` and `ContextMenu` from `armed-overlays.tsx` render only
 * their trigger element (props merged as `render` would) and no content. The
 * boundary arms on the first pointer entry or focus, which always precedes an
 * interaction with anything inside it, and the real parts mount then.
 *
 * Outside a boundary the context is armed, so every other surface is unchanged.
 */
const InteractionArmedContext = React.createContext(true);

export function useInteractionArmed(): boolean {
  return React.useContext(InteractionArmedContext);
}

/** Re-arms a subtree (for example an overlay forced open while its row is not). */
export const InteractionArmedProvider = InteractionArmedContext.Provider;

// Touch has no hover: a tap would arm and be lost to the remount in one go.
function prefersEagerMount(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(hover: none), (pointer: coarse)').matches;
}

const FOCUSABLE =
  'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
const TOOLTIP_TRIGGER = '[data-armed-tooltip-trigger], [data-base-ui-tooltip-trigger]';

type PendingTooltipHover = {
  root: HTMLElement;
  index: number;
  clientX: number;
  clientY: number;
  pointerType: string;
};

/**
 * Arms on the first pointer entry or keyboard focus into the element the
 * returned handlers are spread on. Arming remounts the triggers inside (they
 * gain their Base UI parts), so it must never land inside a press: Chromium
 * drops the click when the pressed node is replaced before pointerup.
 *
 * - Pointer entry commits synchronously. React schedules a `pointerenter`
 *   update at continuous priority, which can otherwise commit between the
 *   pointerdown and pointerup of an immediate click. When entry lands directly
 *   on a tooltip trigger, the hover entry is replayed onto the newly mounted
 *   Base UI trigger once its listeners attach so edge tooltips still open.
 * - A press that starts on an unarmed boundary (no entry seen, for example a
 *   row scrolled under a still pointer) keeps the plain trigger: its focus does
 *   not arm, and arming waits until the press and its click are dispatched.
 * - A keyboard focus that arms the boundary is handed back to the same trigger,
 *   found by its position among the focusable elements.
 */
export function useInteractionArm(): {
  armed: boolean;
  armHandlers: {
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => void;
    onPointerLeave: () => void;
    onPointerDownCapture: (event: React.PointerEvent<HTMLElement>) => void;
    onFocusCapture: (event: React.FocusEvent<HTMLElement>) => void;
  };
} {
  const [armed, setArmed] = React.useState(prefersEagerMount);
  const armedRef = React.useRef(armed);
  armedRef.current = armed;
  const pressingRef = React.useRef(false);
  const pendingFocusRef = React.useRef<{ root: HTMLElement; index: number } | null>(null);
  const pendingHoverRef = React.useRef<PendingTooltipHover | null>(null);

  const onPointerEnter = React.useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (armedRef.current || pressingRef.current) return;
    const root = event.currentTarget;
    if (event.pointerType !== 'touch' && event.target instanceof Element) {
      const trigger = event.target.closest<HTMLElement>(TOOLTIP_TRIGGER);
      if (trigger && root.contains(trigger)) {
        const index = Array.from(root.querySelectorAll<HTMLElement>(TOOLTIP_TRIGGER)).indexOf(
          trigger
        );
        if (index >= 0) {
          pendingHoverRef.current = {
            root,
            index,
            clientX: event.clientX,
            clientY: event.clientY,
            pointerType: event.pointerType || 'mouse',
          };
        }
      }
    }
    armedRef.current = true;
    flushSync(() => setArmed(true));
  }, []);

  const onPointerLeave = React.useCallback(() => {
    pendingHoverRef.current = null;
  }, []);

  const onPointerDownCapture = React.useCallback(() => {
    pendingHoverRef.current = null;
    if (armedRef.current || pressingRef.current) return;
    pressingRef.current = true;
    const view = window;
    const release = () => {
      view.removeEventListener('pointerup', release, true);
      view.removeEventListener('pointercancel', release, true);
      // The click follows pointerup in the same dispatch; arm in a later task.
      view.setTimeout(() => {
        pressingRef.current = false;
        setArmed(true);
      }, 0);
    };
    view.addEventListener('pointerup', release, true);
    view.addEventListener('pointercancel', release, true);
  }, []);

  const onFocusCapture = React.useCallback((event: React.FocusEvent<HTMLElement>) => {
    if (armedRef.current || pressingRef.current) return;
    const root = event.currentTarget;
    const focusables = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
    pendingFocusRef.current = { root, index: focusables.indexOf(event.target as HTMLElement) };
    armedRef.current = true;
    setArmed(true);
  }, []);

  React.useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (!armed || !pending || pending.index < 0) return;
    const active = document.activeElement;
    if (active && active !== document.body && pending.root.contains(active)) return;
    pending.root.querySelectorAll<HTMLElement>(FOCUSABLE)[pending.index]?.focus({
      preventScroll: true,
    });
  }, [armed]);

  // Runs after child `useEffect`s have mounted Base UI's native `mouseenter`
  // listeners on the newly armed tooltip trigger.
  React.useEffect(() => {
    const pending = pendingHoverRef.current;
    pendingHoverRef.current = null;
    if (!armed || !pending || !pending.root.isConnected) return;
    const trigger = pending.root.querySelectorAll<HTMLElement>(TOOLTIP_TRIGGER)[pending.index];
    if (!trigger || !trigger.isConnected) return;
    // In real browsers, skip replay if the pointer has already moved off the
    // trigger; jsdom never matches `:hover`, so only trust a positive root hit.
    if (pending.root.matches(':hover') && !trigger.matches(':hover')) return;
    const PointerCtor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    trigger.dispatchEvent(
      new PointerCtor('pointerover', {
        bubbles: true,
        clientX: pending.clientX,
        clientY: pending.clientY,
        ...(PointerCtor === PointerEvent ? { pointerType: pending.pointerType } : {}),
      })
    );
    trigger.dispatchEvent(
      new MouseEvent('mouseenter', {
        bubbles: false,
        clientX: pending.clientX,
        clientY: pending.clientY,
      })
    );
  }, [armed]);

  return {
    armed,
    armHandlers: { onPointerEnter, onPointerLeave, onPointerDownCapture, onFocusCapture },
  };
}
