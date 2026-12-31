interface ImeAwareKeyboardEvent {
  key: string;
  target?: EventTarget | null;
  currentTarget?: EventTarget | null;
  nativeEvent: Omit<NativeImeAwareKeyboardEvent, 'key'>;
}

interface NativeImeAwareKeyboardEvent {
  key: string;
  target?: EventTarget | null;
  currentTarget?: EventTarget | null;
  isComposing?: boolean;
  keyCode?: number;
  which?: number;
}

export const POST_COMPOSITION_ENTER_GUARD_MS = 50;

type CompositionEndRecord = {
  endedAt: number;
  consumedEvent: object | null;
};

const recentCompositionEndByTarget = new WeakMap<EventTarget, CompositionEndRecord>();

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Record when an element finished an IME composition so a confirming `Enter`
 * keydown that WebKit/Safari dispatches immediately after `compositionend`
 * (with `isComposing: false` and `keyCode: 13`) is still recognized as part of
 * the composition commit rather than a send or menu selection.
 */
export function recordImeCompositionEnd(
  target: EventTarget | null | undefined,
  timestamp: number = nowMs()
): void {
  if (!target) return;
  recentCompositionEndByTarget.set(target, { endedAt: timestamp, consumedEvent: null });
}

/** Clear any pending post-composition Enter guard for `target`. */
export function clearImeCompositionEnd(target: EventTarget | null | undefined): void {
  if (!target) return;
  recentCompositionEndByTarget.delete(target);
}

function resolveGuardRecord(
  currentTarget: EventTarget | null | undefined,
  target: EventTarget | null | undefined
): { owner: EventTarget; record: CompositionEndRecord } | null {
  if (currentTarget) {
    const record = recentCompositionEndByTarget.get(currentTarget);
    if (record) return { owner: currentTarget, record };
  }
  if (target) {
    const record = recentCompositionEndByTarget.get(target);
    if (record) return { owner: target, record };
  }
  return null;
}

function isPostCompositionConfirmingEnter(
  eventKey: string,
  eventIdentity: object,
  currentTarget: EventTarget | null | undefined,
  target: EventTarget | null | undefined
): boolean {
  if (eventKey !== 'Enter') return false;
  const resolved = resolveGuardRecord(currentTarget, target);
  if (!resolved) return false;
  const { owner, record } = resolved;
  if (record.consumedEvent === eventIdentity) return true;
  if (record.consumedEvent !== null) return false;
  if (nowMs() - record.endedAt <= POST_COMPOSITION_ENTER_GUARD_MS) {
    record.consumedEvent = eventIdentity;
    return true;
  }
  recentCompositionEndByTarget.delete(owner);
  return false;
}

function isDirectImeComposingEvent(event: NativeImeAwareKeyboardEvent): boolean {
  if (event.isComposing) return true;
  if (event.key === 'Process') return true;
  return event.keyCode === 229 || event.which === 229;
}

/**
 * IME composition detection for keydown handlers.
 *
 * `nativeEvent.isComposing` is the primary signal, but some browsers/IMEs
 * only expose composition via key=Process or keyCode/which=229, and WebKit
 * fires `compositionend` right before the confirming `Enter` keydown.
 */
export function isImeComposingKeyboardEvent(event: ImeAwareKeyboardEvent): boolean {
  if (
    isDirectImeComposingEvent({
      key: event.key,
      isComposing: event.nativeEvent.isComposing,
      keyCode: event.nativeEvent.keyCode,
      which: event.nativeEvent.which,
    })
  ) {
    return true;
  }
  return isPostCompositionConfirmingEnter(
    event.key,
    event.nativeEvent,
    event.currentTarget ?? event.nativeEvent.currentTarget,
    event.target ?? event.nativeEvent.target
  );
}

/**
 * Native-event variant for window/document listeners and Radix dismiss layers.
 */
export function isImeComposingNativeKeyboardEvent(event: NativeImeAwareKeyboardEvent): boolean {
  if (isDirectImeComposingEvent(event)) return true;

  return isPostCompositionConfirmingEnter(event.key, event, event.currentTarget, event.target);
}

interface DuplicatedImeCommitEchoInput {
  nextValue: string;
  lastStableComposingValue: string;
  inputType?: string;
  isComposing?: boolean;
  committedData?: string;
}

interface CompositionInsertTextEchoInput {
  nextValue: string;
  committedData?: string;
  inputType?: string;
  compositionStartValue: string;
  compositionStartSelectionStart: number;
  compositionStartSelectionEnd: number;
  lastStableComposingValue: string;
}

/**
 * Detect iOS WeChat IME duplicated commit echo in this shape:
 * stable composing value "token" -> onChange(insertFromComposition, isComposing=true) "tokentoken".
 *
 * When this happens, the real committed value is usually the single copy.
 */
export function resolveDuplicatedImeCommitEcho({
  nextValue,
  lastStableComposingValue,
  inputType,
  isComposing,
  committedData,
}: DuplicatedImeCommitEchoInput): string | null {
  if (inputType !== 'insertFromComposition') return null;
  if (!isComposing) return null;
  if (committedData && nextValue === `${committedData}${committedData}`) {
    return committedData;
  }
  if (lastStableComposingValue === '') return null;
  if (nextValue !== `${lastStableComposingValue}${lastStableComposingValue}`) return null;
  return lastStableComposingValue;
}

/**
 * Resolve iOS WeChat IME insertText commit echo:
 * compositionEnd reports stale preedit text, then input(insertText, data=<commit>)
 * appends committed text after the stale preedit ("ni h你好").
 *
 * In that case we reconstruct the committed value from composition-start snapshot.
 *
 * IMPORTANT: This should only trigger when the committed data matches what was
 * reported in compositionEnd. If the input data doesn't match the composition
 * result (e.g., user pressed space after Chinese input), we should not intervene.
 */
export function resolveCompositionInsertTextEcho({
  nextValue,
  committedData,
  inputType,
  compositionStartValue,
  compositionStartSelectionStart,
  compositionStartSelectionEnd,
  lastStableComposingValue,
}: CompositionInsertTextEchoInput): string | null {
  if (inputType !== 'insertText') return null;
  if (!committedData) return null;

  // Check if this is a regular keystroke after composition ended (e.g., space, punctuation).
  // When user presses space/punctuation right after CJK composition:
  // - committedData is the single character typed (" ", "。", etc.)
  // - lastStableComposingValue is the final CJK result (e.g., "一二三")
  // These are unrelated, so we should not treat this as a commit echo.
  const isWhitespaceOrSinglePunctuation = /^\s$|^[^\w\s]$/.test(committedData);
  const composingValueIsCjk =
    lastStableComposingValue && /[\u4e00-\u9fa5]/.test(lastStableComposingValue);
  const isUnrelatedToComposition =
    isWhitespaceOrSinglePunctuation &&
    composingValueIsCjk &&
    !lastStableComposingValue.includes(committedData) &&
    !committedData.includes(lastStableComposingValue);
  if (isUnrelatedToComposition) {
    return null;
  }

  const max = compositionStartValue.length;
  const start = Math.max(0, Math.min(max, compositionStartSelectionStart));
  const end = Math.max(start, Math.min(max, compositionStartSelectionEnd));
  const committedValue =
    compositionStartValue.slice(0, start) + committedData + compositionStartValue.slice(end);

  if (committedValue === nextValue) {
    return committedValue;
  }

  if (!lastStableComposingValue) return null;

  const hasPreeditEcho =
    nextValue.includes(lastStableComposingValue) &&
    nextValue.endsWith(committedData) &&
    committedValue.length < nextValue.length;
  if (!hasPreeditEcho) return null;

  return committedValue;
}

/**
 * Generic duplicated-half detection used by awaiting-commit fallback paths.
 */
export function resolveDuplicatedHalfValue(value: string, base: string): string | null {
  if (base === '') return null;
  if (value !== `${base}${base}`) return null;
  return base;
}
