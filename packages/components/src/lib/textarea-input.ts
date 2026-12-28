export function filterTextareaInsertions(filter: (text: string, retained: string) => string) {
  return (field: HTMLTextAreaElement | null) => {
    if (!field) return;
    const beforeInput = (event: InputEvent) => {
      if (!event.cancelable || event.defaultPrevented || event.isComposing || !event.data) return;
      const { value, selectionStart, selectionEnd } = field;
      const text = filter(event.data, value.slice(0, selectionStart) + value.slice(selectionEnd));
      if (text === event.data) return;
      if (!text || field.ownerDocument.execCommand?.('insertText', false, text)) {
        event.preventDefault();
      }
    };
    field.addEventListener('beforeinput', beforeInput);
    return () => field.removeEventListener('beforeinput', beforeInput);
  };
}
