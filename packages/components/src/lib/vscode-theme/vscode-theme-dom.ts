import { createThemeCssVariables } from './vscode-theme-css';
import type { LodyResolvedVSCodeTheme } from './vscode-theme-schemas';

export type VSCodeThemeCssApplication = {
  themeId: string;
  dispose: () => void;
};

type AppliedThemeRecord = {
  token: symbol;
  themeId: string;
  variableNames: string[];
};

const appliedThemeRecords = new WeakMap<HTMLElement, AppliedThemeRecord>();

export const THEME_TRANSITION_GUARD_ATTR = 'data-lody-theme-transition-guard';

const THEME_TRANSITION_GUARD_CSS =
  '*, *::before, *::after { transition: none !important; animation-duration: 0s !important; }';

type TransitionSuppressionState = {
  depth: number;
  styleElement: HTMLStyleElement;
  rafId: number | null;
};

const transitionSuppressionStates = new WeakMap<Document, TransitionSuppressionState>();

const flushThemeStyles = (doc: Document, root: HTMLElement): void => {
  const win = doc.defaultView;
  if (win) {
    void win.getComputedStyle(root).opacity;
  }
};

const clearTransitionSuppression = (doc: Document, state: TransitionSuppressionState): void => {
  if (state.rafId !== null) {
    doc.defaultView?.cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  state.styleElement.remove();
  if (transitionSuppressionStates.get(doc) === state) {
    transitionSuppressionStates.delete(doc);
  }
};

export type ThemeTransitionSuppressionFinishOptions = {
  /**
   * Flush computed styles before scheduling next-frame cleanup. Defaults to
   * `true`; pass `false` when pre-arming the guard immediately before an
   * external listener (such as `next-themes`'s `matchMedia` callback) mutates
   * the DOM.
   */
  flush?: boolean;
};

/**
 * Synchronously disables CSS transitions and animations while a theme switch
 * mutates root classes and CSS custom properties, forces style recalculation so
 * the new colors commit without starting intermediate transitions, and removes
 * the guard on the next animation frame. Re-entrant per document so nested or
 * rapid theme switches share a single `<style>` element.
 */
export const beginThemeTransitionSuppression = (
  root: HTMLElement
): ((options?: ThemeTransitionSuppressionFinishOptions) => void) => {
  const doc = root.ownerDocument;
  const head = doc.head;
  if (!head) {
    return () => {};
  }

  let state = transitionSuppressionStates.get(doc);
  if (state) {
    if (state.rafId !== null) {
      doc.defaultView?.cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (!state.styleElement.isConnected) {
      head.appendChild(state.styleElement);
    }
  } else {
    const styleElement = doc.createElement('style');
    styleElement.setAttribute(THEME_TRANSITION_GUARD_ATTR, 'true');
    styleElement.textContent = THEME_TRANSITION_GUARD_CSS;
    head.appendChild(styleElement);
    state = { depth: 0, styleElement, rafId: null };
    transitionSuppressionStates.set(doc, state);
  }

  state.depth += 1;
  let finished = false;

  return (options) => {
    if (finished) return;
    finished = true;
    if (transitionSuppressionStates.get(doc) !== state) return;
    state.depth = Math.max(0, state.depth - 1);
    if (state.depth > 0) return;

    const shouldFlush = options?.flush !== false;
    if (shouldFlush) {
      flushThemeStyles(doc, root);
    }

    const win = doc.defaultView;
    if (typeof win?.requestAnimationFrame === 'function') {
      state.rafId = win.requestAnimationFrame(() => {
        state.rafId = null;
        if (transitionSuppressionStates.get(doc) !== state || state.depth > 0) return;
        flushThemeStyles(doc, root);
        clearTransitionSuppression(doc, state);
      });
    } else if (!shouldFlush) {
      queueMicrotask(() => {
        if (transitionSuppressionStates.get(doc) !== state || state.depth > 0) return;
        clearTransitionSuppression(doc, state);
      });
    } else {
      clearTransitionSuppression(doc, state);
    }
  };
};

export const cancelThemeTransitionSuppression = (root: HTMLElement): void => {
  const doc = root.ownerDocument;
  const state = transitionSuppressionStates.get(doc);
  if (state) {
    clearTransitionSuppression(doc, state);
  }
};

/**
 * Applies resolved VS Code theme CSS variables to `root`. Callers swapping
 * themes directly should apply the next theme before disposing the previous
 * handle (or wrap the swap with `beginThemeTransitionSuppression`) so the
 * transition guard stays active across the handoff.
 */
export const applyVSCodeThemeCssVariables = (
  root: HTMLElement,
  theme: LodyResolvedVSCodeTheme
): VSCodeThemeCssApplication => {
  const variables = createThemeCssVariables(theme);
  const variableNames = Object.keys(variables);
  const token = Symbol(`lody-vscode-theme:${theme.id}`);
  const previous = appliedThemeRecords.get(root);
  const finishTransitionSuppression =
    previous && previous.themeId !== theme.id ? beginThemeTransitionSuppression(root) : undefined;

  try {
    if (previous) {
      for (const name of previous.variableNames) {
        root.style.removeProperty(name);
      }
    }

    root.dataset.lodyVscodeTheme = theme.id;
    for (const [name, value] of Object.entries(variables)) {
      root.style.setProperty(name, value);
    }
    appliedThemeRecords.set(root, { token, themeId: theme.id, variableNames });
  } finally {
    finishTransitionSuppression?.();
  }

  return {
    themeId: theme.id,
    dispose: () => {
      const current = appliedThemeRecords.get(root);
      if (current?.token === token) {
        for (const name of variableNames) {
          root.style.removeProperty(name);
        }
        appliedThemeRecords.delete(root);
      }
      if (root.dataset.lodyVscodeTheme === theme.id) {
        delete root.dataset.lodyVscodeTheme;
      }
    },
  };
};
