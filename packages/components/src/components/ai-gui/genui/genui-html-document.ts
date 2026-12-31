/**
 * Sandboxed inline HTML escape hatch document builder (`genui-html`).
 *
 * Reuses Lody's zero-network `STATIC_HTML_PREVIEW_CONTENT_SECURITY_POLICY` so
 * self-contained `<canvas>`, WebGL, Web Audio, and physics widgets execute
 * inside an opaque-origin `credentialless` iframe with no network exfiltration,
 * while inheriting Lody's live `@lody/ui` design tokens and light/dark theme.
 */
import { colors } from '@lody/ui/tokens/colors.stylex';
import { STATIC_HTML_PREVIEW_CONTENT_SECURITY_POLICY } from '../../sessions/static-html-preview-document';

export const GENUI_HTML_CHANNEL = 'lody-genui-html';
export const GENUI_HTML_MIN_HEIGHT = 120;
export const GENUI_HTML_DEFAULT_HEIGHT = 280;
export const GENUI_HTML_MAX_HEIGHT = 720;
export const GENUI_HTML_EXPANDED_MAX_HEIGHT = 960;
/**
 * The viewport height a widget is told it has. The host sizes the frame from the
 * widget's content, so content must never size itself from the frame: the two would
 * push each other up to the maximum height and never shrink back.
 */
const NOMINAL_VIEWPORT_HEIGHT = GENUI_HTML_DEFAULT_HEIGHT;
export const GENUI_HTML_SANDBOX = 'allow-scripts';
export const GENUI_HTML_ALLOW =
  "accelerometer 'none'; autoplay 'none'; camera 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'; encrypted-media 'none'; fullscreen 'none'; geolocation 'none'; gyroscope 'none'; microphone 'none'; midi 'none'";

export interface GenuiHtmlThemeSnapshot {
  readonly colorScheme: 'light' | 'dark';
  readonly vars: Readonly<Record<string, string>>;
}

const LIGHT_FALLBACK: Readonly<Record<string, string>> = {
  '--lody-bg': 'hsl(0 0% 100%)',
  '--lody-surface': 'hsl(0 0% 100%)',
  '--lody-surface-secondary': 'hsl(0 0% 97.5%)',
  '--lody-text': 'hsl(0 0% 11%)',
  '--lody-text-muted': 'hsl(0 0% 46%)',
  '--lody-border': 'hsl(0 0% 91.6%)',
  '--lody-accent': 'hsl(220 82% 65%)',
  '--lody-on-accent': 'hsl(0 0% 100%)',
  '--lody-success': 'hsl(151 55% 36%)',
  '--lody-warning': 'hsl(32 90% 48%)',
  '--lody-danger': 'hsl(356 72% 47%)',
};

const DARK_FALLBACK: Readonly<Record<string, string>> = {
  '--lody-bg': 'hsl(0 0% 6.3%)',
  '--lody-surface': 'hsl(0 0% 8.6%)',
  '--lody-surface-secondary': 'hsl(0 0% 13.7%)',
  '--lody-text': 'hsl(0 0% 100%)',
  '--lody-text-muted': 'hsl(0 0% 62.7%)',
  '--lody-border': 'hsl(0 0% 15.7%)',
  '--lody-accent': 'hsl(27 100% 80%)',
  '--lody-on-accent': 'hsl(0 0% 0%)',
  '--lody-success': 'hsl(151 60% 52%)',
  '--lody-warning': 'hsl(43 96% 56%)',
  '--lody-danger': 'hsl(0 100% 75%)',
};

const FONT_VARS: Readonly<Record<string, string>> = {
  '--lody-radius': '10px',
  '--lody-font-sans':
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif',
  '--lody-font-mono':
    'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)',
};

const STYLEX_VAR_REF = /^var\((--[^),\s]+)/;

function readStylexVar(
  computed: CSSStyleDeclaration | null,
  tokenRef: string,
  fallback: string
): string {
  if (!computed) return fallback;
  const match = STYLEX_VAR_REF.exec(tokenRef);
  if (!match) return fallback;
  const value = computed.getPropertyValue(match[1]).trim();
  return value || fallback;
}

export function detectHostColorScheme(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined
): 'light' | 'dark' {
  if (!doc) return 'light';
  const root = doc.documentElement;
  if (root.classList.contains('dark') || root.getAttribute('data-theme') === 'dark') return 'dark';
  if (root.classList.contains('light') || root.getAttribute('data-theme') === 'light')
    return 'light';
  if (root.style.colorScheme === 'dark') return 'dark';
  if (root.style.colorScheme === 'light') return 'light';
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function readHostThemeSnapshot(hostElement?: HTMLElement | null): GenuiHtmlThemeSnapshot {
  const doc =
    hostElement?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);
  const colorScheme = detectHostColorScheme(doc);
  const base = colorScheme === 'dark' ? DARK_FALLBACK : LIGHT_FALLBACK;
  const target = hostElement ?? doc?.documentElement ?? null;
  const computed =
    target && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(target)
      : null;

  const fontSans = computed?.fontFamily?.trim();
  return {
    colorScheme,
    vars: {
      '--lody-bg': readStylexVar(computed, colors.background, base['--lody-bg']),
      '--lody-surface': readStylexVar(computed, colors.elevatedBackground, base['--lody-surface']),
      '--lody-surface-secondary': readStylexVar(
        computed,
        colors.secondaryBackground,
        base['--lody-surface-secondary']
      ),
      '--lody-text': readStylexVar(computed, colors.label, base['--lody-text']),
      '--lody-text-muted': readStylexVar(
        computed,
        colors.secondaryLabel,
        base['--lody-text-muted']
      ),
      '--lody-border': readStylexVar(computed, colors.separator, base['--lody-border']),
      '--lody-accent': readStylexVar(computed, colors.accent, base['--lody-accent']),
      '--lody-on-accent': readStylexVar(computed, colors.onAccent, base['--lody-on-accent']),
      '--lody-success': readStylexVar(computed, colors.success, base['--lody-success']),
      '--lody-warning': readStylexVar(computed, colors.warning, base['--lody-warning']),
      '--lody-danger': readStylexVar(computed, colors.destructive, base['--lody-danger']),
      '--lody-radius': FONT_VARS['--lody-radius'],
      '--lody-font-sans': fontSans || FONT_VARS['--lody-font-sans'],
      '--lody-font-mono': FONT_VARS['--lody-font-mono'],
    },
  };
}

export function extractHtmlTitle(sourceHtml: string): string | null {
  const match = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(sourceHtml);
  const trimmed = match?.[1]?.trim();
  return trimmed ? trimmed : null;
}

const escapeScript = (script: string): string => script.replace(/<\/script/giu, '<\\/script');

function formatThemeCss(theme: GenuiHtmlThemeSnapshot): string {
  const decls = Object.entries(theme.vars)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n');
  return `:root {\n  color-scheme: ${theme.colorScheme};\n${decls}\n}\n*, *::before, *::after { box-sizing: border-box; }\nhtml, body {\n  margin: 0;\n  padding: 0;\n  background: transparent;\n  color: var(--lody-text);\n  font-family: var(--lody-font-sans);\n  font-size: 13px;\n  line-height: 1.5;\n  -webkit-font-smoothing: antialiased;\n}\nhtml {\n  height: ${NOMINAL_VIEWPORT_HEIGHT}px !important;\n  min-height: 0 !important;\n}\nbody { display: flow-root; }`;
}

const VIEWPORT_HEIGHT_LENGTH = /(-?(?:\d+\.?\d*|\.\d+))[sld]?v(h|b|min|max)\b/giu;
const VIEWPORT_LENGTH_PREV = /[\w.-]/;

/** Resolves CSS lengths that follow the frame height against the nominal viewport. */
function pinViewportHeightUnits(css: string): string {
  return css.replace(
    VIEWPORT_HEIGHT_LENGTH,
    (match, amount: string, unit: string, offset: number, source: string) => {
      if (offset > 0 && VIEWPORT_LENGTH_PREV.test(source[offset - 1] ?? '')) return match;
      const pinned = `${(Number(amount) * NOMINAL_VIEWPORT_HEIGHT) / 100}px`;
      const kind = unit.toLowerCase();
      if (kind === 'h' || kind === 'b') return pinned;
      // A negative amount swaps which of the two lengths is the smaller one.
      const pick = (kind === 'min') === Number(amount) >= 0 ? 'min' : 'max';
      return `${pick}(${amount}vw, ${pinned})`;
    }
  );
}

function buildBridgeScript(nonce: string): string {
  const channel = JSON.stringify(GENUI_HTML_CHANNEL);
  const token = JSON.stringify(nonce);
  return `(function(){
  var CHANNEL = ${channel};
  var NONCE = ${token};
  var parentWin = window.parent;
  var post = parentWin && typeof parentWin.postMessage === 'function'
    ? parentWin.postMessage.bind(parentWin)
    : function(){};
  function send(payload) {
    try { post(Object.assign({ channel: CHANNEL, nonce: NONCE }, payload), '*'); } catch (_) {}
  }
  function callCapability(action, args) {
    var active = navigator.userActivation ? Boolean(navigator.userActivation.isActive) : true;
    send({ type: 'capability', action: action, args: args, userActivated: active });
  }
  try {
    Object.defineProperty(window, 'lody', {
      value: Object.freeze({
        copy: function(text) { callCapability('copy', [String(text ?? '')]); },
        sendPrompt: function(text) { callCapability('sendPrompt', [String(text ?? '')]); },
        fillPrompt: function(text) { callCapability('fillPrompt', [String(text ?? '')]); },
        toast: function(message, tone) { callCapability('toast', [String(message ?? ''), tone]); }
      }),
      configurable: false,
      writable: false
    });
  } catch (_) {}

  window.addEventListener('message', function(ev) {
    var d = ev && ev.data;
    if (!d || d.channel !== CHANNEL || d.nonce !== NONCE) return;
    if (d.type === 'theme' && d.vars && typeof d.vars === 'object') {
      var root = document.documentElement;
      if (d.colorScheme === 'light' || d.colorScheme === 'dark') {
        root.style.colorScheme = d.colorScheme;
      }
      var keys = Object.keys(d.vars);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf('--lody-') === 0 && typeof d.vars[k] === 'string') {
          root.style.setProperty(k, d.vars[k]);
        }
      }
    }
  });

  try {
    Object.defineProperty(window, 'innerHeight', { get: function() { return ${NOMINAL_VIEWPORT_HEIGHT}; } });
  } catch (_) {}

  // Bottom edge of the visible content. scrollHeight cannot be used: it is never
  // smaller than the frame, so the frame could not shrink.
  function contentBottom(element) {
    var rect = element.getBoundingClientRect();
    var style = getComputedStyle(element);
    if (style.display === 'none' || style.position === 'fixed') return 0;
    var bottom = rect.height > 0 ? rect.bottom : 0;
    if (style.overflowY !== 'visible' && element !== document.body) return bottom;
    if (element instanceof SVGElement) return bottom;
    for (var i = 0; i < element.children.length; i++) {
      bottom = Math.max(bottom, contentBottom(element.children[i]));
    }
    return bottom;
  }

  var lastHeight = 0;
  var scheduled = false;
  function measureHeight() {
    scheduled = false;
    var body = document.body;
    if (!body) return;
    var margin = parseFloat(getComputedStyle(body).marginBottom) || 0;
    var h = Math.ceil(contentBottom(body) + window.scrollY + margin);
    if (h > 0 && Math.abs(h - lastHeight) >= 2) {
      lastHeight = h;
      send({ type: 'resize', height: h });
    }
  }
  function scheduleMeasure() {
    if (scheduled) return;
    scheduled = true;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(measureHeight);
    else setTimeout(measureHeight, 16);
  }
  window.addEventListener('load', scheduleMeasure);
  document.addEventListener('DOMContentLoaded', function() {
    scheduleMeasure();
    if (typeof ResizeObserver === 'function' && document.body) {
      try {
        var ro = new ResizeObserver(scheduleMeasure);
        ro.observe(document.body);
      } catch (_) {}
    }
  });
})();`;
}

/**
 * Wrap model-authored self-contained HTML in Lody's zero-network CSP, shared
 * `--lody-*` theme tokens, resize observer, and narrow `window.lody` bridge.
 */
export function buildGenuiHtmlDocument(
  sourceHtml: string,
  options: {
    readonly nonce: string;
    readonly theme: GenuiHtmlThemeSnapshot;
  }
): string {
  const doc = new DOMParser().parseFromString(sourceHtml, 'text/html');
  doc.documentElement.setAttribute('data-lody-genui-html', 'true');

  // Host owns CSP, referrer policy, and base URI; strip any author overrides.
  doc.querySelectorAll('meta[http-equiv], meta[name], base').forEach((element) => {
    const httpEquiv = element.getAttribute('http-equiv')?.trim().toLowerCase();
    const name = element.getAttribute('name')?.trim().toLowerCase();
    if (
      element.tagName === 'BASE' ||
      httpEquiv === 'content-security-policy' ||
      httpEquiv === 'refresh' ||
      name === 'referrer'
    ) {
      element.remove();
    }
  });

  doc.querySelectorAll('style').forEach((element) => {
    element.textContent = pinViewportHeightUnits(element.textContent ?? '');
  });
  doc.querySelectorAll('[style]').forEach((element) => {
    element.setAttribute('style', pinViewportHeightUnits(element.getAttribute('style') ?? ''));
  });

  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = STATIC_HTML_PREVIEW_CONTENT_SECURITY_POLICY;

  const referrer = doc.createElement('meta');
  referrer.name = 'referrer';
  referrer.content = 'no-referrer';

  const viewport = doc.createElement('meta');
  viewport.name = 'viewport';
  viewport.content = 'width=device-width, initial-scale=1';

  const base = doc.createElement('base');
  base.href = 'https://html-file-preview.invalid/';

  const themeStyle = doc.createElement('style');
  themeStyle.setAttribute('data-lody-genui-theme', 'true');
  themeStyle.textContent = formatThemeCss(options.theme);

  const bridgeScript = doc.createElement('script');
  bridgeScript.setAttribute('data-lody-genui-bridge', 'true');
  bridgeScript.textContent = escapeScript(buildBridgeScript(options.nonce));

  doc.head.prepend(policy, referrer, viewport, base, themeStyle, bridgeScript);
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

export function generateBridgeNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
}

export function clampGenuiHtmlHeight(height: number, expanded: boolean): number {
  const max = expanded ? GENUI_HTML_EXPANDED_MAX_HEIGHT : GENUI_HTML_MAX_HEIGHT;
  if (!Number.isFinite(height)) return GENUI_HTML_DEFAULT_HEIGHT;
  return Math.max(GENUI_HTML_MIN_HEIGHT, Math.min(max, Math.ceil(height)));
}

/**
 * Bounds the number of simultaneously live `genui-html` iframes so a long
 * conversation with multiple Canvas/WebGL widgets cannot exhaust memory.
 * When a new surface activates beyond `maxActive`, the oldest active surface
 * is put to sleep and can be resumed on click.
 */
export interface GenuiHtmlActiveRegistry {
  activate(id: string, sleep: () => void): void;
  deactivate(id: string): void;
  readonly size: number;
}

export function createGenuiHtmlActiveRegistry(maxActive = 3): GenuiHtmlActiveRegistry {
  const active = new Map<string, () => void>();
  return {
    activate(id, sleep) {
      active.delete(id);
      active.set(id, sleep);
      while (active.size > maxActive) {
        const oldest = active.entries().next().value;
        if (!oldest) break;
        const [oldId, oldSleep] = oldest;
        active.delete(oldId);
        oldSleep();
      }
    },
    deactivate(id) {
      active.delete(id);
    },
    get size() {
      return active.size;
    },
  };
}

export const defaultGenuiHtmlActiveRegistry = createGenuiHtmlActiveRegistry(3);
