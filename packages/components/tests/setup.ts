class MemoryStorage implements Storage {
  readonly #values = new Map<string, string>();

  get length(): number {
    return this.#values.size;
  }

  clear(): void {
    for (const key of this.#values.keys()) {
      delete (this as unknown as Record<string, string>)[key];
    }
    this.#values.clear();
  }

  getItem(key: string): string | null {
    return this.#values.get(String(key)) ?? null;
  }

  key(index: number): string | null {
    return [...this.#values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    const normalizedKey = String(key);
    this.#values.delete(normalizedKey);
    delete (this as unknown as Record<string, string>)[normalizedKey];
  }

  setItem(key: string, value: string): void {
    const normalizedKey = String(key);
    this.#values.set(normalizedKey, String(value));
    Object.defineProperty(this, normalizedKey, {
      configurable: true,
      enumerable: true,
      get: () => this.#values.get(normalizedKey),
      set: (nextValue: string) => this.#values.set(normalizedKey, String(nextValue)),
    });
  }
}

function readJsdomStorage(name: 'localStorage' | 'sessionStorage'): Storage | undefined {
  const jsdomWindow = (globalThis as { jsdom?: { window: Window } }).jsdom?.window;
  try {
    return jsdomWindow?.[name];
  } catch {
    // A jsdom origin without storage access throws here; tests still need the
    // same deterministic browser boundary as Node-only suites.
    return undefined;
  }
}

function installStorage(name: 'localStorage' | 'sessionStorage'): void {
  // Node 26 ships its own Web Storage globals, which Vitest's jsdom environment
  // leaves in place. They are not jsdom `Storage` instances, so StorageEvent,
  // `Storage.prototype` spies and quota behavior break unless jsdom's own wins.
  const jsdomStorage = readJsdomStorage(name);
  if (jsdomStorage !== undefined) {
    Object.defineProperty(globalThis, name, { configurable: true, value: jsdomStorage });
    return;
  }

  let storage: Storage | undefined;
  try {
    storage = globalThis[name];
  } catch {
    // Accessing Node's localStorage without a backing file can throw.
  }
  if (storage != null) return;

  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: new MemoryStorage(),
  });
}

installStorage('localStorage');
installStorage('sessionStorage');

if (
  typeof Blob !== 'undefined' &&
  typeof FileReader !== 'undefined' &&
  typeof Blob.prototype.arrayBuffer !== 'function'
) {
  // jsdom's Blob has no promise readers; browsers and Node have them.
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    writable: true,
    value(this: Blob): Promise<ArrayBuffer> {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(this);
      });
    },
  });
}

if (typeof document !== 'undefined' && typeof document.elementFromPoint !== 'function') {
  // jsdom has no layout or hit testing. Tests with drop targets provide their
  // own hit results; ordinary pointer movement hits no target.
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    writable: true,
    value: (): Element | null => null,
  });
}

if (typeof Element !== 'undefined' && typeof Element.prototype.getAnimations !== 'function') {
  // jsdom does not run Web Animations. Base UI waits for subtree animations
  // before measuring scroll areas, so expose the empty animation set here.
  Object.defineProperty(Element.prototype, 'getAnimations', {
    configurable: true,
    writable: true,
    value: (): Animation[] => [],
  });
  // Preserve Base UI's no-animation path for dialog/popover teardown: adding
  // getAnimations alone would make those parts start waiting for another frame.
  Object.defineProperty(globalThis, 'BASE_UI_ANIMATIONS_DISABLED', {
    configurable: true,
    writable: true,
    value: true,
  });
}

if (typeof window !== 'undefined' && typeof window.PointerEvent !== 'function') {
  class TestPointerEvent extends window.MouseEvent {
    readonly pointerType: string;
    readonly pointerId: number;

    constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
      super(type, init);
      this.pointerType = init.pointerType ?? '';
      this.pointerId = 1;
    }
  }

  Object.defineProperty(window, 'PointerEvent', {
    configurable: true,
    value: TestPointerEvent,
  });
  Object.defineProperty(globalThis, 'PointerEvent', {
    configurable: true,
    value: TestPointerEvent,
  });
}

if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => true,
      }) as MediaQueryList,
  });
}

// jsdom has no layout, so Range carries no geometry; the composer editor
// (Lexical) measures the caret to keep it scrolled into view.
if (typeof Range !== 'undefined' && typeof Range.prototype.getBoundingClientRect !== 'function') {
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  Range.prototype.getClientRects = () =>
    Object.assign([] as DOMRect[], { item: () => null }) as unknown as DOMRectList;
}
