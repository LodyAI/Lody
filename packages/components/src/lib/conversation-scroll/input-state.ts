import type { StickyMode } from './types';

export const TOUCH_TAIL_IDLE_MS = 150;
export const NATIVE_SCROLL_END_WATCHDOG_MS = 300;
export const LATE_FLING_WINDOW_MS = 1000;

export interface ScrollGesture {
  bottoms: number[];
  down: boolean;
}

export interface MomentumStats {
  compensations: number;
  interruptions: number;
}

export type CompensationCheck = 'none' | 'pending' | 'moved';

export type InputState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'pointer';
      readonly gesture: ScrollGesture | null;
      readonly scrollEnded: boolean;
    }
  | { readonly kind: 'settling'; readonly gesture: ScrollGesture }
  | {
      readonly kind: 'discrete';
      readonly frame: number | null;
      readonly gesture: ScrollGesture | null;
    }
  | { readonly kind: 'touch-dragging'; readonly gesture: ScrollGesture | null }
  | {
      readonly kind: 'touch-momentum';
      readonly gesture: ScrollGesture | null;
      readonly stats: MomentumStats;
      readonly compensation: CompensationCheck;
    };

export const IDLE_INPUT: InputState = { kind: 'idle' };

export const hasReaderEvidence = (state: InputState): boolean =>
  state.kind !== 'idle' && state.kind !== 'settling';

export const isTouchInput = (state: InputState): boolean =>
  state.kind === 'touch-dragging' || state.kind === 'touch-momentum';

export const inputGesture = (state: InputState): ScrollGesture | null =>
  state.kind === 'idle' ? null : state.gesture;

export function withInputGesture(state: InputState, gesture: ScrollGesture | null): InputState {
  switch (state.kind) {
    case 'idle':
      return state;
    case 'settling':
      return gesture ? { kind: 'settling', gesture } : IDLE_INPUT;
    case 'pointer':
      return { kind: 'pointer', gesture, scrollEnded: false };
    case 'discrete':
      return { kind: 'discrete', frame: gesture ? null : state.frame, gesture };
    case 'touch-dragging':
      return { kind: 'touch-dragging', gesture };
    case 'touch-momentum':
      return { ...state, gesture };
  }
}

export function stepPointerHeld(
  state: InputState,
  held: boolean
): { readonly state: InputState; readonly settledGesture: ScrollGesture | null } {
  if (held) {
    return {
      state:
        state.kind === 'pointer'
          ? state
          : { kind: 'pointer', gesture: null, scrollEnded: false },
      settledGesture: null,
    };
  }
  if (state.kind !== 'pointer') {
    return { state, settledGesture: null };
  }
  if (state.gesture && state.scrollEnded) {
    return { state: IDLE_INPUT, settledGesture: state.gesture };
  }
  return {
    state: state.gesture ? { kind: 'settling', gesture: state.gesture } : IDLE_INPUT,
    settledGesture: null,
  };
}

export function stepPointerScrollEnd(
  state: Extract<InputState, { kind: 'pointer' }>
): Extract<InputState, { kind: 'pointer' }> {
  return {
    kind: 'pointer',
    gesture: state.gesture,
    scrollEnded: state.gesture !== null,
  };
}

export function recordInputBottom(
  state: InputState,
  maxScrollTop: number,
  maxBottoms: number
): void {
  const bottoms = inputGesture(state)?.bottoms;
  if (!bottoms || bottoms[bottoms.length - 1] === maxScrollTop) return;
  bottoms.push(maxScrollTop);
  if (bottoms.length > maxBottoms) bottoms.shift();
}

export function isShrinkGapNear(
  scrollTop: number,
  shift: number,
  baseContentTop: number,
  overscan: number
): boolean {
  if (shift >= 0) return false;
  return scrollTop - overscan < baseContentTop - shift;
}

export function isShiftBoundaryViolated(
  scrollTop: number,
  shift: number,
  baseContentTop: number,
  overscan: number,
  input: InputState
): boolean {
  if (shift < 0) return isShrinkGapNear(scrollTop, shift, baseContentTop, overscan);
  if (shift > 0) return input.kind === 'touch-dragging' && scrollTop <= 0.5;
  return false;
}

export function shouldAbsorbPendingShift(
  scrollTop: number,
  inBounds: boolean,
  shift: number,
  baseContentTop: number,
  overscan: number,
  input: InputState
): 'none' | 'origin-settle' | 'origin-boundary' {
  if (shift === 0 || !inBounds) return 'none';
  if (!isTouchInput(input)) return 'origin-settle';
  if (isShiftBoundaryViolated(scrollTop, shift, baseContentTop, overscan, input)) {
    return 'origin-boundary';
  }
  return 'none';
}

export interface OriginShiftPolicyInput {
  readonly supportsShift: boolean;
  readonly currentShift: number;
  readonly baseContentTop: number;
  readonly overscan: number;
  readonly input: InputState;
  readonly intentKind: StickyMode;
  readonly isGliding: boolean;
  readonly isNavigationReason: boolean;
  readonly isRelativeTx: boolean;
  readonly rawSampled: number;
  readonly logicalSampled: number;
  readonly target: number;
}

export type OriginShiftAction =
  | { readonly kind: 'keep' }
  | { readonly kind: 'absorb' }
  | { readonly kind: 'shift'; readonly delta: number };

export function decideOriginShift(params: OriginShiftPolicyInput): OriginShiftAction {
  const {
    supportsShift,
    currentShift,
    baseContentTop,
    overscan,
    input,
    intentKind,
    isGliding,
    isNavigationReason,
    isRelativeTx,
    rawSampled,
    logicalSampled,
    target,
  } = params;
  const touchHolding = isTouchInput(input);
  const elastic = Math.abs(rawSampled - logicalSampled) >= 0.5;
  const keepable = isRelativeTx || (intentKind === 'follow' && !isGliding && !isNavigationReason);

  const boundaryOffset = Math.min(logicalSampled, target);
  if (
    currentShift !== 0 &&
    (!keepable ||
      (!elastic &&
        (!touchHolding ||
          isShiftBoundaryViolated(boundaryOffset, currentShift, baseContentTop, overscan, input))))
  ) {
    return { kind: 'absorb' };
  }

  const change = target - logicalSampled;
  if (
    supportsShift &&
    (touchHolding || elastic) &&
    (inputGesture(input) !== null || currentShift !== 0 || elastic) &&
    isRelativeTx &&
    Math.abs(change) >= 0.5
  ) {
    const nextShift = currentShift + change;
    if (
      !elastic &&
      isShiftBoundaryViolated(logicalSampled, nextShift, baseContentTop, overscan, input)
    ) {
      return currentShift !== 0 ? { kind: 'absorb' } : { kind: 'keep' };
    }
    return { kind: 'shift', delta: change };
  }

  return { kind: 'keep' };
}

export interface TouchPoint {
  readonly id: number;
  readonly x: number;
  readonly y: number;
}

export type TouchAdapterState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'dragging';
      readonly id: number;
      readonly originX: number;
      readonly originY: number;
      readonly scrolled: boolean;
    }
  | {
      readonly kind: 'momentum-tail';
      readonly awaitingFirstScroll: boolean;
      readonly sampledTop: number;
      readonly nativeScrollEnd: boolean;
      readonly token: number;
    }
  | {
      readonly kind: 'late-fling-window';
      readonly expiresAtMs: number;
    };

export const IDLE_TOUCH_ADAPTER: TouchAdapterState = { kind: 'idle' };

export type TouchAdapterEvent =
  | { readonly type: 'touch-start'; readonly touch: TouchPoint | null }
  | {
      readonly type: 'touch-move';
      readonly touch: TouchPoint | null;
      readonly scrollable: boolean;
      readonly nestedScrollsUp: boolean;
      readonly nestedScrollsDown: boolean;
    }
  | {
      readonly type: 'touch-end';
      readonly touch: TouchPoint | null;
      readonly scrollable: boolean;
      readonly nestedScrollsUp: boolean;
      readonly nestedScrollsDown: boolean;
      readonly controllerSawScroll: boolean;
      readonly scrollTop: number;
      readonly nativeScrollEnd: boolean;
    }
  | {
      readonly type: 'touch-cancel';
      readonly controllerSawScroll: boolean;
      readonly scrollTop: number;
      readonly nativeScrollEnd: boolean;
    }
  | {
      readonly type: 'scroll';
      readonly scrollTop: number;
      readonly isOwnWrite: boolean;
      readonly nowMs: number;
      readonly nativeScrollEnd: boolean;
    }
  | { readonly type: 'scroll-end' }
  | {
      readonly type: 'tail-timeout';
      readonly token: number;
      readonly scrollTop: number;
      readonly nowMs: number;
      readonly hasPendingShift: boolean;
    }
  | { readonly type: 'cancel-all'; readonly notifyControllerCancel?: boolean };

export type TouchAdapterEffect =
  | { readonly type: 'cancel-timer' }
  | { readonly type: 'arm-timer'; readonly token: number; readonly delayMs: number }
  | { readonly type: 'controller-touch-start' }
  | { readonly type: 'controller-touch-release'; readonly continuesAfterRelease: boolean }
  | { readonly type: 'controller-release-up' }
  | { readonly type: 'controller-scroll-end' };

export interface TouchAdapterTransition {
  readonly state: TouchAdapterState;
  readonly effects: readonly TouchAdapterEffect[];
}

function classifyVerticalTouch(
  dragging: Extract<TouchAdapterState, { kind: 'dragging' }>,
  touch: TouchPoint,
  scrollable: boolean,
  nestedScrollsUp: boolean,
  nestedScrollsDown: boolean
): 'none' | 'up' | 'down' {
  const dx = touch.x - dragging.originX;
  const dy = touch.y - dragging.originY;
  if (Math.abs(dy) <= Math.max(1, Math.abs(dx))) return 'none';
  if (!scrollable) return 'none';
  if (dy > 0 ? nestedScrollsUp : nestedScrollsDown) return 'none';
  return dy > 0 ? 'up' : 'down';
}

const tailDelayFor = (nativeScrollEnd: boolean, awaitingFirstScroll: boolean): number =>
  nativeScrollEnd && !awaitingFirstScroll ? NATIVE_SCROLL_END_WATCHDOG_MS : TOUCH_TAIL_IDLE_MS;

export function stepTouchAdapter(
  state: TouchAdapterState,
  event: TouchAdapterEvent,
  nextToken: () => number
): TouchAdapterTransition {
  const cancelTimerIfArmed = (): TouchAdapterEffect[] =>
    state.kind === 'momentum-tail' ? [{ type: 'cancel-timer' }] : [];

  switch (event.type) {
    case 'touch-start': {
      const effects = cancelTimerIfArmed();
      if (!event.touch) {
        effects.push({ type: 'controller-touch-release', continuesAfterRelease: false });
        return { state: IDLE_TOUCH_ADAPTER, effects };
      }
      effects.push({ type: 'controller-touch-start' });
      return {
        state: {
          kind: 'dragging',
          id: event.touch.id,
          originX: event.touch.x,
          originY: event.touch.y,
          scrolled: false,
        },
        effects,
      };
    }

    case 'touch-move': {
      if (state.kind !== 'dragging') return { state, effects: [] };
      if (!event.touch || event.touch.id !== state.id) {
        return {
          state: IDLE_TOUCH_ADAPTER,
          effects: [{ type: 'controller-touch-release', continuesAfterRelease: false }],
        };
      }
      const direction = classifyVerticalTouch(
        state,
        event.touch,
        event.scrollable,
        event.nestedScrollsUp,
        event.nestedScrollsDown
      );
      if (direction === 'none') return { state, effects: [] };
      return {
        state: state.scrolled ? state : { ...state, scrolled: true },
        effects: direction === 'up' ? [{ type: 'controller-release-up' }] : [],
      };
    }

    case 'touch-end': {
      if (state.kind !== 'dragging') return { state, effects: [] };
      if (!event.touch || event.touch.id !== state.id) {
        return {
          state: IDLE_TOUCH_ADAPTER,
          effects: [{ type: 'controller-touch-release', continuesAfterRelease: false }],
        };
      }
      const direction = classifyVerticalTouch(
        state,
        event.touch,
        event.scrollable,
        event.nestedScrollsUp,
        event.nestedScrollsDown
      );
      const effects: TouchAdapterEffect[] = [];
      if (direction === 'up') effects.push({ type: 'controller-release-up' });
      const continues = state.scrolled || direction !== 'none' || event.controllerSawScroll;
      effects.push({ type: 'controller-touch-release', continuesAfterRelease: continues });
      if (!continues) return { state: IDLE_TOUCH_ADAPTER, effects };
      const token = nextToken();
      const delayMs = tailDelayFor(event.nativeScrollEnd, true);
      effects.push({ type: 'arm-timer', token, delayMs });
      return {
        state: {
          kind: 'momentum-tail',
          awaitingFirstScroll: true,
          sampledTop: event.scrollTop,
          nativeScrollEnd: event.nativeScrollEnd,
          token,
        },
        effects,
      };
    }

    case 'touch-cancel': {
      if (state.kind !== 'dragging') return { state, effects: [] };
      const continues = state.scrolled || event.controllerSawScroll;
      const effects: TouchAdapterEffect[] = [
        { type: 'controller-touch-release', continuesAfterRelease: continues },
      ];
      if (!continues) return { state: IDLE_TOUCH_ADAPTER, effects };
      const token = nextToken();
      const delayMs = tailDelayFor(event.nativeScrollEnd, true);
      effects.push({ type: 'arm-timer', token, delayMs });
      return {
        state: {
          kind: 'momentum-tail',
          awaitingFirstScroll: true,
          sampledTop: event.scrollTop,
          nativeScrollEnd: event.nativeScrollEnd,
          token,
        },
        effects,
      };
    }

    case 'scroll': {
      if (state.kind === 'momentum-tail') {
        if (event.isOwnWrite) return { state, effects: [] };
        const token = nextToken();
        const delayMs = tailDelayFor(state.nativeScrollEnd, false);
        return {
          state: {
            kind: 'momentum-tail',
            awaitingFirstScroll: false,
            sampledTop: event.scrollTop,
            nativeScrollEnd: state.nativeScrollEnd,
            token,
          },
          effects: [{ type: 'cancel-timer' }, { type: 'arm-timer', token, delayMs }],
        };
      }
      if (state.kind === 'late-fling-window') {
        if (event.isOwnWrite || event.nowMs > state.expiresAtMs) {
          return { state: IDLE_TOUCH_ADAPTER, effects: [] };
        }
        const token = nextToken();
        const delayMs = tailDelayFor(event.nativeScrollEnd, false);
        return {
          state: {
            kind: 'momentum-tail',
            awaitingFirstScroll: false,
            sampledTop: event.scrollTop,
            nativeScrollEnd: event.nativeScrollEnd,
            token,
          },
          effects: [
            { type: 'controller-touch-release', continuesAfterRelease: true },
            { type: 'arm-timer', token, delayMs },
          ],
        };
      }
      return { state, effects: [] };
    }

    case 'scroll-end': {
      if (state.kind === 'dragging') {
        return { state, effects: [{ type: 'controller-scroll-end' }] };
      }
      const effects = cancelTimerIfArmed();
      effects.push({ type: 'controller-scroll-end' });
      return { state: IDLE_TOUCH_ADAPTER, effects };
    }

    case 'tail-timeout': {
      if (state.kind !== 'momentum-tail' || state.token !== event.token) {
        return { state, effects: [] };
      }
      if (Math.abs(event.scrollTop - state.sampledTop) >= 1) {
        const token = nextToken();
        const delayMs = tailDelayFor(state.nativeScrollEnd, state.awaitingFirstScroll);
        return {
          state: { ...state, sampledTop: event.scrollTop, token },
          effects: [{ type: 'arm-timer', token, delayMs }],
        };
      }
      const openLateWindow =
        !state.nativeScrollEnd && state.awaitingFirstScroll && !event.hasPendingShift;
      return {
        state: openLateWindow
          ? { kind: 'late-fling-window', expiresAtMs: event.nowMs + LATE_FLING_WINDOW_MS }
          : IDLE_TOUCH_ADAPTER,
        effects: [{ type: 'controller-scroll-end' }],
      };
    }

    case 'cancel-all': {
      const effects = cancelTimerIfArmed();
      if (event.notifyControllerCancel) {
        effects.push({ type: 'controller-touch-release', continuesAfterRelease: false });
      }
      return { state: IDLE_TOUCH_ADAPTER, effects };
    }
  }
}
