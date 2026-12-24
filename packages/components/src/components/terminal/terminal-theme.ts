import type { ITheme } from '@xterm/xterm';

// Bridges the shared theme system (CSS custom properties declared in
// style/index.css) into the color/font shapes xterm.js needs. xterm renders to
// canvas and cannot consume `var(--x)` directly, so we resolve the `--terminal-*`
// fields to concrete colors at runtime and re-read them whenever the theme changes.
//
// Because the active VS Code theme override writes onto the same base tokens
// (--background/--foreground/--selection) and exposes its terminal palette as
// --vscode-terminal-ansi*, reading these `--terminal-*` fields makes the terminal
// track light/dark and the selected VS Code theme with no extra wiring.

const TERMINAL_COLOR_VARS = {
  background: '--terminal-background',
  foreground: '--terminal-foreground',
  cursor: '--terminal-cursor',
  cursorAccent: '--terminal-cursor-accent',
  selectionBackground: '--terminal-selection',
  black: '--terminal-ansi-black',
  red: '--terminal-ansi-red',
  green: '--terminal-ansi-green',
  yellow: '--terminal-ansi-yellow',
  blue: '--terminal-ansi-blue',
  magenta: '--terminal-ansi-magenta',
  cyan: '--terminal-ansi-cyan',
  white: '--terminal-ansi-white',
  brightBlack: '--terminal-ansi-bright-black',
  brightRed: '--terminal-ansi-bright-red',
  brightGreen: '--terminal-ansi-bright-green',
  brightYellow: '--terminal-ansi-bright-yellow',
  brightBlue: '--terminal-ansi-bright-blue',
  brightMagenta: '--terminal-ansi-bright-magenta',
  brightCyan: '--terminal-ansi-bright-cyan',
  brightWhite: '--terminal-ansi-bright-white',
} as const satisfies Partial<Record<keyof ITheme, string>>;

// Used only if `--font-terminal` is somehow unset (it is always defined in
// style/index.css); keeps xterm monospace rather than falling back to serif.
const FALLBACK_TERMINAL_FONT =
  'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';

const COLOR_SRGB_PATTERN =
  /^color\(\s*srgb\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)(?:\s*\/\s*([0-9.eE+-]+))?\s*\)$/i;

/**
 * Normalize CSS Color 4 `color(srgb ...)` strings (emitted by `getComputedStyle`
 * for `color-mix(in srgb, ...)`) to `rgb()/rgba()` so xterm.js parses them cleanly.
 */
function normalizeResolvedColor(cssColor: string): string {
  const match = COLOR_SRGB_PATTERN.exec(cssColor.trim());
  if (!match) return cssColor;
  const channel = (raw: string) => Math.round(Math.min(1, Math.max(0, Number(raw))) * 255);
  const r = channel(match[1]!);
  const g = channel(match[2]!);
  const b = channel(match[3]!);
  if (match[4] !== undefined) {
    const a = Math.min(1, Math.max(0, Number(match[4])));
    if (a < 1) return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  return `rgb(${r}, ${g}, ${b})`;
}

function resolveTerminalSurfaceFallback(
  host: HTMLElement,
  hostStyle: CSSStyleDeclaration,
  canvasBg: string,
  resolveColor: (cssColor: string) => string
): string | undefined {
  const dockSurface = host.closest<HTMLElement>('[data-terminal-dock-surface]');
  if (dockSurface) {
    const surfaceBg = normalizeResolvedColor(getComputedStyle(dockSurface).backgroundColor);
    if (
      surfaceBg &&
      surfaceBg !== 'transparent' &&
      surfaceBg !== 'rgba(0, 0, 0, 0)' &&
      surfaceBg !== canvasBg
    ) {
      return surfaceBg;
    }
  }
  if (hostStyle.getPropertyValue('--sidebar-background').trim()) {
    const sidebarBg = resolveColor('hsl(var(--sidebar-background))');
    if (sidebarBg && sidebarBg !== canvasBg) {
      return sidebarBg;
    }
  }
  if (
    hostStyle.getPropertyValue('--foreground').trim() &&
    hostStyle.getPropertyValue('--background').trim()
  ) {
    const tintedBg = resolveColor(
      'color-mix(in srgb, hsl(var(--foreground)) 3.5%, hsl(var(--background)))'
    );
    if (tintedBg && tintedBg !== canvasBg) {
      return tintedBg;
    }
  }
  return undefined;
}

/**
 * Resolve the `--terminal-*` CSS fields (in the context of `host`, so light/dark
 * and VS Code overrides apply) into an xterm theme. Values are normalized to
 * `rgb()/rgba()` via a throwaway probe so xterm parses them regardless of whether
 * the underlying token was authored as hex, `hsl()`, or carries an alpha channel.
 */
export function buildTerminalTheme(host: HTMLElement): ITheme {
  const hostStyle = getComputedStyle(host);
  const probe = document.createElement('span');
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  // Global reduced-motion styles must not animate synchronous color reads.
  probe.style.transitionProperty = 'none';
  host.appendChild(probe);
  try {
    const resolveColor = (cssColor: string): string => {
      probe.style.setProperty('color', cssColor);
      return normalizeResolvedColor(getComputedStyle(probe).color);
    };
    const theme: ITheme = {};
    for (const key of Object.keys(TERMINAL_COLOR_VARS) as Array<keyof typeof TERMINAL_COLOR_VARS>) {
      const resolved = resolveColor(`var(${TERMINAL_COLOR_VARS[key]})`);
      if (resolved) {
        theme[key] = resolved;
      }
    }
    // When the active theme leaves --terminal-background identical to the chat
    // canvas (--background), match xterm's canvas to the terminal dock's surface
    // so embedded terminal output reads as a distinct pane with no padding seam.
    if (hostStyle.getPropertyValue('--background').trim()) {
      const canvasBg = resolveColor('hsl(var(--background))');
      if (theme.background && canvasBg && theme.background === canvasBg) {
        const surfaceBg = resolveTerminalSurfaceFallback(host, hostStyle, canvasBg, resolveColor);
        if (surfaceBg) {
          theme.background = surfaceBg;
          if (theme.cursorAccent === canvasBg) {
            theme.cursorAccent = surfaceBg;
          }
        }
      }
    }
    return theme;
  } finally {
    host.removeChild(probe);
  }
}

/** Resolve the shared `--font-terminal` stack for the xterm `fontFamily` option. */
export function readTerminalFontFamily(host: HTMLElement): string {
  const value = getComputedStyle(host).getPropertyValue('--font-terminal').trim();
  return value || FALLBACK_TERMINAL_FONT;
}

function quoteTerminalFontFamily(fontFamily: string): string {
  return `"${fontFamily.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** Add a user-selected primary font to the app's existing monospace fallback stack. */
export function resolveTerminalFontFamily(host: HTMLElement, fontFamily: string): string {
  const fallback = readTerminalFontFamily(host);
  return fontFamily ? `${quoteTerminalFontFamily(fontFamily)}, ${fallback}` : fallback;
}

/** CSS font-family value used by the lightweight terminal settings preview. */
export function buildTerminalFontPreviewFamily(fontFamily: string): string {
  return fontFamily
    ? `${quoteTerminalFontFamily(fontFamily)}, var(--font-terminal)`
    : 'var(--font-terminal)';
}

/** Font shorthand used to wait for the selected face before xterm measures its cells. */
export function buildTerminalFontLoadSpec(fontFamily: string, fontSize: number): string {
  const family = fontFamily ? quoteTerminalFontFamily(fontFamily) : "'JetBrains Mono'";
  return `${fontSize}px ${family}`;
}
