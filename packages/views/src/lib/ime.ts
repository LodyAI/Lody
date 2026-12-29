interface ImeAwareKeyboardEvent {
  key: string;
  nativeEvent: Omit<NativeImeAwareKeyboardEvent, 'key'>;
}

interface NativeImeAwareKeyboardEvent {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  which?: number;
}

export function isImeComposingKeyboardEvent(event: ImeAwareKeyboardEvent): boolean {
  return isImeComposingNativeKeyboardEvent({
    key: event.key,
    isComposing: event.nativeEvent.isComposing,
    keyCode: event.nativeEvent.keyCode,
    which: event.nativeEvent.which,
  });
}

export function isImeComposingNativeKeyboardEvent(event: NativeImeAwareKeyboardEvent): boolean {
  if (event.isComposing) return true;
  if (event.key === 'Process') return true;
  return event.keyCode === 229 || event.which === 229;
}
