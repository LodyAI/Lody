type StatePreservingParent = HTMLElement & {
  moveBefore?: (node: Node, child: Node | null) => void;
};

export const supportsStatePreservingMove = (): boolean =>
  typeof HTMLElement !== 'undefined' &&
  typeof (HTMLElement.prototype as StatePreservingParent).moveBefore === 'function';

export function moveNodePreservingState(parent: HTMLElement, node: Node): boolean {
  const statePreservingParent = parent as StatePreservingParent;
  if (
    node.isConnected &&
    parent.isConnected &&
    node.ownerDocument === parent.ownerDocument &&
    typeof statePreservingParent.moveBefore === 'function'
  ) {
    try {
      statePreservingParent.moveBefore(node, null);
      return true;
    } catch {
      // Fall through when the engine rejects an atomic move.
    }
  }
  parent.appendChild(node);
  return false;
}

export function createOffscreenParkingLot(options: {
  attribute: string;
  className?: string;
  style?: Partial<CSSStyleDeclaration>;
}): () => HTMLDivElement {
  let lot: HTMLDivElement | null = null;
  return () => {
    if (lot?.isConnected) return lot;
    lot = document.createElement('div');
    if (options.className) lot.className = options.className;
    if (options.style) Object.assign(lot.style, options.style);
    lot.inert = true;
    lot.setAttribute('aria-hidden', 'true');
    lot.setAttribute(options.attribute, 'true');
    document.body.appendChild(lot);
    return lot;
  };
}
