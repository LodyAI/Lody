const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'radio',
  'range',
  'submit',
  'reset',
  'color',
  'file',
]);

/**
 * Cross-realm DOM guards for components and document-level listeners that run
 * inside detached `about:blank` popup windows, where `instanceof Node`,
 * `Element`, or `HTMLElement` fails against nodes from the foreign realm.
 */
export function isDomNode(value: unknown): value is Node {
  return (
    value !== null &&
    typeof value === 'object' &&
    'nodeType' in value &&
    typeof (value as { nodeType?: unknown }).nodeType === 'number'
  );
}

export function isDomElement(value: unknown): value is Element {
  return isDomNode(value) && value.nodeType === 1;
}

export function isHtmlElement(value: unknown): value is HTMLElement {
  return isDomElement(value) && value.namespaceURI === XHTML_NAMESPACE;
}

export function isEditableFormControl(
  target: EventTarget | null,
  options?: { readonly includeNonTextInputs?: boolean }
): boolean {
  if (!isHtmlElement(target)) return false;
  if (target.isContentEditable) return true;
  const tagName = target.tagName.toUpperCase();
  if (tagName === 'TEXTAREA' || tagName === 'SELECT') return true;
  if (tagName !== 'INPUT') return false;
  if (options?.includeNonTextInputs) return true;
  const inputType = typeof (target as HTMLInputElement).type === 'string'
    ? (target as HTMLInputElement).type
    : '';
  return !NON_TEXT_INPUT_TYPES.has(inputType);
}
