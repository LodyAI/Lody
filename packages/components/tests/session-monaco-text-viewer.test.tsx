// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createdEditors: Array<{
  options: Record<string, unknown>;
  disposed: boolean;
}> = [];

vi.mock('monaco-editor/min/vs/editor/editor.main.css', () => ({}));
vi.mock('../src/lib/session-monaco-workers', () => ({
  configureSessionMonacoWorkers: () => {},
}));
vi.mock('../src/lib/session-monaco-languages', () => ({
  ensureSessionMonacoLanguages: async () => {},
}));
vi.mock('../src/lib/session-monaco-language-providers', () => ({
  ensureCodeCollabMonacoLanguageProviders: () => {},
}));
vi.mock('monaco-editor/esm/vs/editor/editor.api.js', () => {
  const disposable = { dispose: () => {} };
  const createFakeModel = (value: string) => {
    let text = value;
    return {
      getValue: () => text,
      setValue: (next: string) => {
        text = next;
      },
      getValueLength: () => text.length,
      getLineCount: () => text.split('\n').length,
      getLineMaxColumn: () => 1,
      getOffsetAt: () => 0,
      getPositionAt: () => ({ lineNumber: 1, column: 1 }),
      onDidChangeContent: () => disposable,
      dispose: () => {},
    };
  };

  return {
    Uri: {
      parse: (value: string) => ({ toString: () => value }),
    },
    Range: class {
      constructor(
        public startLineNumber: number,
        public startColumn: number,
        public endLineNumber: number,
        public endColumn: number
      ) {}
    },
    Selection: class {
      constructor(
        public selectionStartLineNumber: number,
        public selectionStartColumn: number,
        public positionLineNumber: number,
        public positionColumn: number
      ) {}
    },
    KeyMod: { CtrlCmd: 2048, Shift: 1024 },
    KeyCode: { F12: 70 },
    editor: {
      ScrollType: { Immediate: 1 },
      getModel: () => null,
      createModel: (text: string) => createFakeModel(text),
      setModelLanguage: () => {},
      setTheme: () => {},
      create: (_container: HTMLElement, initialOptions: Record<string, unknown>) => {
        const record = {
          options: { ...initialOptions },
          disposed: false,
        };
        createdEditors.push(record);
        return {
          updateOptions: (patch: Record<string, unknown>) => {
            Object.assign(record.options, patch);
          },
          createDecorationsCollection: () => ({
            set: () => {},
            clear: () => {},
          }),
          onDidChangeCursorSelection: () => disposable,
          onDidScrollChange: () => disposable,
          addAction: () => disposable,
          getSelection: () => null,
          setSelection: () => {},
          revealPositionInCenterIfOutsideViewport: () => {},
          setPosition: () => {},
          revealLineInCenter: () => {},
          focus: () => {},
          getAction: () => null,
          dispose: () => {
            record.disposed = true;
          },
        };
      },
    },
  };
});

import { fontLigaturesEnabledAtom } from '../src/atoms/settings';
import { SessionMonacoTextViewer } from '../src/components/sessions/session-monaco-text-viewer';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('SessionMonacoTextViewer', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    createdEditors.length = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    window.localStorage.clear();
    root = undefined;
    container = undefined;
  });

  it('initializes Monaco fontLigatures from fontLigaturesEnabledAtom and updates on change', async () => {
    const store = createStore();
    store.set(fontLigaturesEnabledAtom, false);

    await act(async () => {
      root?.render(
        <Provider store={store}>
          <SessionMonacoTextViewer text="const eq = a !== b;" language="typescript" resolvedTheme="light" />
        </Provider>
      );
    });

    expect(createdEditors).toHaveLength(1);
    expect(createdEditors[0]?.options.fontLigatures).toBe(false);

    await act(async () => {
      store.set(fontLigaturesEnabledAtom, true);
    });

    expect(createdEditors[0]?.options.fontLigatures).toBe(true);

    await act(async () => {
      store.set(fontLigaturesEnabledAtom, false);
    });

    expect(createdEditors[0]?.options.fontLigatures).toBe(false);
  });

  it('defaults Monaco fontLigatures to true when fontLigaturesEnabledAtom is enabled', async () => {
    const store = createStore();

    await act(async () => {
      root?.render(
        <Provider store={store}>
          <SessionMonacoTextViewer text="const arrow = () => {};" language="typescript" resolvedTheme="dark" />
        </Provider>
      );
    });

    expect(createdEditors).toHaveLength(1);
    expect(createdEditors[0]?.options.fontLigatures).toBe(true);
  });
});
