// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionFileBinaryPreview } from '../src/components/sessions/session-file-binary-preview';
import { SessionFilePdfPreview } from '../src/components/sessions/session-file-pdf-preview';
import { ThemeProvider } from '../src/theme-provider';
import { SessionFilePptxRenderer } from '../src/components/sessions/session-file-pptx-renderer';
import { SessionFileCsvPreview } from '../src/components/sessions/session-file-csv-preview';
import { PopupWindowShell } from '../src/lib/popup-window-portal';
import {
  SessionFileXlsxRenderer,
  XlsxSheetBar,
} from '../src/components/sessions/session-file-xlsx-renderer';
import Papa from 'papaparse';
import { readXlsxSelectionClipboard } from '../src/components/sessions/session-file-xlsx-clipboard';
import { createSpreadsheetClipboard } from '../src/components/sessions/session-file-spreadsheet-clipboard';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();

const pdfMock = vi.hoisted(() => {
  type Listener = (event: unknown) => void;
  class MockEventBus {
    private readonly listeners = new Map<string, Set<Listener>>();
    readonly dispatched: Array<{ name: string; payload: Record<string, unknown> }> = [];
    on(name: string, listener: Listener) {
      let set = this.listeners.get(name);
      if (!set) {
        set = new Set();
        this.listeners.set(name, set);
      }
      set.add(listener);
    }
    off(name: string, listener: Listener) {
      this.listeners.get(name)?.delete(listener);
    }
    dispatch(name: string, payload: Record<string, unknown>) {
      this.dispatched.push({ name, payload });
      for (const listener of this.listeners.get(name) ?? []) {
        listener(payload);
      }
    }
  }
  const state: {
    eventBus: MockEventBus | null;
    viewer: {
      pdfDocument: unknown;
      pagesCount: number;
      currentPageNumber: number;
      currentScale: number;
      currentScaleValue: string | null;
      pagesRotation: number;
      setDocument: (doc: unknown) => void;
      update: () => void;
    } | null;
  } = { eventBus: null, viewer: null };
  return { MockEventBus, state };
});

vi.mock('../src/components/sessions/session-file-pdf.worker.js?worker&url', () => ({
  default: 'blob:mock-pdf-worker',
}));

vi.mock('pdfjs-dist/legacy/web/pdf_viewer.css', () => ({}));

vi.mock('pdfjs-dist/legacy/web/pdf_viewer.mjs', () => ({
  EventBus: class extends pdfMock.MockEventBus {
    constructor() {
      super();
      pdfMock.state.eventBus = this;
    }
  },
  LinkTarget: { BLANK: 2 },
  PDFFindController: class {},
  PDFLinkService: class {
    setViewer() {}
    setDocument() {}
  },
  PDFViewer: class {
    pdfDocument: unknown = null;
    pagesCount = 4;
    currentPageNumber = 1;
    currentScale = 1;
    currentScaleValue: string | null = 'page-width';
    pagesRotation = 0;
    constructor() {
      pdfMock.state.viewer = this;
    }
    setDocument(doc: unknown) {
      this.pdfDocument = doc;
      if (doc) {
        pdfMock.state.eventBus?.dispatch('pagesinit', {});
      }
    }
    update() {}
  },
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: () => ({
    promise: Promise.resolve({
      getPage: async () => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
        }),
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
      }),
    }),
    destroy: async () => {},
  }),
}));

const worksheet = vi.hoisted(() => vi.fn());
vi.mock('@extend-ai/react-xlsx', () => ({
  setWasmSource: () => {},
  useXlsxViewerController: worksheet,
  XlsxViewer: (props: { toolbar?: () => React.ReactNode }) => (
    <div>
      {props.toolbar?.()}
      <div role="grid">
        <div role="gridcell" tabIndex={0} />
      </div>
    </div>
  ),
}));

const pptxViewerMock = vi.hoisted(() => ({
  lastProps: null as null | {
    source: ArrayBuffer;
    slideIndex: number;
    zoom: string | number;
    showThumbnails: boolean;
    onLoad?: (presentation: { document: { slides: unknown[] } }) => void;
    onError?: () => void;
  },
}));
vi.mock('@extend-ai/react-pptx', () => ({
  setWasmSource: () => {},
  ReactPptxViewer: (props: {
    source: ArrayBuffer;
    slideIndex: number;
    zoom: string | number;
    showThumbnails: boolean;
    onLoad?: (presentation: { document: { slides: unknown[] } }) => void;
    onError?: () => void;
  }) => {
    pptxViewerMock.lastProps = props;
    return (
      <div
        data-testid="mock-pptx-viewer"
        data-slide-index={props.slideIndex}
        data-zoom={String(props.zoom)}
        data-show-thumbnails={String(props.showThumbnails)}
      />
    );
  },
}));

describe('spreadsheet clipboard', () => {
  it('preserves rectangular values in text and HTML without interpreting cell markup', () => {
    const rows = [
      ['line 1\nline 2', 'tab\there', '"quoted"', ''],
      ['<img src=x>&', '', '0', ''],
    ];
    const data = createSpreadsheetClipboard(rows);
    expect(Papa.parse(data.text, { delimiter: '\t' }).data).toEqual(rows);
    const table = new DOMParser().parseFromString(data.html, 'text/html');
    expect(
      Array.from(table.querySelectorAll('tr'), (row) =>
        Array.from(row.querySelectorAll('td'), (cell) => cell.textContent)
      )
    ).toEqual(rows);
    expect(table.querySelector('img')).toBeNull();
  });

  it('rejects oversized copies rather than silently truncating', () => {
    expect(() => createSpreadsheetClipboard([Array(200_001).fill('')])).toThrow(RangeError);
    expect(() => createSpreadsheetClipboard([['x'.repeat(10 * 1024 * 1024 + 1)]])).toThrow(
      RangeError
    );
  });
});

describe('worker-backed XLSX clipboard', () => {
  const controller = (): Parameters<typeof readXlsxSelectionClipboard>[0] => ({
    activeCell: null,
    activeSheet: {
      workbookSheetIndex: 2,
      rowCount: 3,
      colCount: 3,
      cachedFormulaValues: { B2: '42' },
    } as Parameters<typeof readXlsxSelectionClipboard>[0]['activeSheet'],
    selection: { start: { row: 2, col: 2 }, end: { row: 0, col: 0 } },
    getActiveWorksheet: () => null,
    getCellDisplayValue: () => {
      throw new Error('Worker cells must use batches');
    },
    getRowsBatchAsync: async () => [
      {
        index: 0,
        cells: [
          { col: 0, value: 'R&amp;D' },
          { col: 2, value: '125,000.00' },
        ],
      },
      {
        index: 1,
        cells: [
          { col: 1, value: '#VALUE!', formula: 'A1+1' },
          { col: 2, value: 'line 1\nline 2' },
        ],
      },
      {
        index: 2,
        cells: [
          { col: 0, value: 'Merged' },
          { col: 1, value: 'unused', isMergedSecondary: true },
        ],
      },
    ],
  });

  it('copies a detached grid selection as text and HTML on Ctrl+C', async ({ onTestFinished }) => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    onTestFinished(() => frame.remove());
    const popup = frame.contentDocument!.defaultView!;
    const formats = new Map<string, string>();
    const written = Promise.withResolvers<void>();
    class SheetItem {
      constructor(readonly data: Record<string, Promise<Blob>>) {}
    }
    Object.defineProperty(popup, 'ClipboardItem', { value: SheetItem });
    Object.defineProperty(popup.navigator, 'clipboard', {
      value: {
        write: async ([item]: SheetItem[]) => {
          for (const [type, value] of Object.entries(item.data)) {
            const reader = new popup.FileReader();
            const text = new Promise<string>((resolve, reject) => {
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = () => reject(reader.error);
            });
            reader.readAsText(await value);
            formats.set(type, await text);
          }
          written.resolve();
        },
      },
    });
    worksheet.mockReturnValue({ ...controller(), tabs: [] });
    const root = createRoot(popup.document.body);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    onTestFinished(() => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
      worksheet.mockReset();
    });
    await act(async () =>
      root.render(
        withTestI18n(
          <PopupWindowShell title="Workbook" target={{ host: 'browser', popup }}>
            <SessionFileXlsxRenderer buffer={new ArrayBuffer(0)} path="report.xlsx" />
          </PopupWindowShell>,
          testI18n
        )
      )
    );
    const cell = popup.document.querySelector('[role="gridcell"]')!;
    await act(async () => {
      const key = new popup.KeyboardEvent('keydown', {
        key: 'c',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      cell.dispatchEvent(key);
      expect(key.defaultPrevented).toBe(true);
      await written.promise;
    });
    expect(formats.get('text/plain')).toContain('R&D\t\t125,000.00');
    expect(formats.get('text/html')).toContain('R&amp;D</td>');
  });

  it('copies formatted and cached formula values with rectangular blanks from a worker', async () => {
    const data = await readXlsxSelectionClipboard(controller());
    expect(Papa.parse(data.text, { delimiter: '\t' }).data).toEqual([
      ['R&D', '', '125,000.00'],
      ['', '42', 'line 1\nline 2'],
      ['Merged', '', ''],
    ]);
    const table = new DOMParser().parseFromString(data.html, 'text/html');
    expect(
      Array.from(table.querySelectorAll('tr'), (row) => row.querySelectorAll('td').length)
    ).toEqual([3, 3, 3]);
  });

  it('rejects too-large selections without fetching rows', async () => {
    const value = controller();
    value.selection = { start: { row: 0, col: 0 }, end: { row: 200_000, col: 0 } };
    value.getRowsBatchAsync = async () => {
      throw new Error('An oversized copy must not fetch rows');
    };
    await expect(readXlsxSelectionClipboard(value)).rejects.toBeInstanceOf(RangeError);
  });

  it('discards a worker result when the preview is closed or replaced', async () => {
    const value = controller();
    const abort = new AbortController();
    value.getRowsBatchAsync = async () => {
      abort.abort();
      return [{ index: 0, cells: [{ col: 0, value: 'stale' }] }];
    };
    await expect(readXlsxSelectionClipboard(value, abort.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('XLSX worksheet switcher', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    worksheet.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('switches the active worksheet tab and hides the sheet menu for single-sheet workbooks', async () => {
    const selected: number[] = [];
    const tabs = [
      { id: 'sheet-0', index: 0, kind: 'sheet' as const, name: 'Revenue', sheetIndex: 0 },
      { id: 'sheet-1', index: 1, kind: 'sheet' as const, name: 'Expenses', sheetIndex: 1 },
      { id: 'sheet-2', index: 2, kind: 'sheet' as const, name: 'Summary', sheetIndex: 2 },
    ];
    const renderBar = async (activeTabIndex: number, currentTabs = tabs) => {
      await act(async () =>
        root.render(
          withTestI18n(
            createElement(XlsxSheetBar, {
              controller: {
                tabs: currentTabs,
                activeTabIndex,
                setActiveTabIndex: (index: number) => {
                  selected.push(index);
                },
              },
            }),
            testI18n
          )
        )
      );
    };

    await renderBar(0, [tabs[0]!]);
    expect(container.querySelector('[role="tablist"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="All sheets"]')).toBeNull();

    await renderBar(0);
    expect(container.querySelector('button[aria-label="All sheets"]')).not.toBeNull();
    const tabButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabButtons.map((tab) => tab.textContent)).toEqual(['Revenue', 'Expenses', 'Summary']);
    expect(tabButtons[0]!.getAttribute('aria-selected')).toBe('true');

    await act(async () => tabButtons[2]!.click());
    expect(selected).toEqual([2]);

    await renderBar(2);
    const updatedTabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(updatedTabs[0]!.getAttribute('aria-selected')).toBe('false');
    expect(updatedTabs[2]!.getAttribute('aria-selected')).toBe('true');

    await renderBar(0, []);
    expect(container.querySelector('[data-xlsx-sheet-bar]')).toBeNull();
  });

  it('orders sheet count before zoom and actions, renders the bottom sheet bar, and auto-clears copy status', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    let zoomScale = 100;
    const tabs = [
      { id: 'sheet-0', index: 0, kind: 'sheet' as const, name: 'Revenue', sheetIndex: 0 },
      { id: 'sheet-1', index: 1, kind: 'sheet' as const, name: 'Expenses', sheetIndex: 1 },
      { id: 'sheet-2', index: 2, kind: 'sheet' as const, name: 'Summary', sheetIndex: 2 },
    ];
    class SheetItem {
      constructor(readonly data: Record<string, Promise<Blob>>) {}
    }
    vi.stubGlobal('ClipboardItem', SheetItem);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    onTestFinished(() => {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    });
    const written = Promise.withResolvers<void>();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        write: async ([item]: SheetItem[]) => {
          await Promise.all(Object.values(item.data));
          written.resolve();
        },
      },
    });
    const baseController = {
      activeCell: { row: 0, col: 0 },
      activeSheet: { workbookSheetIndex: 0, rowCount: 1, colCount: 1 },
      selection: { start: { row: 0, col: 0 }, end: { row: 0, col: 0 } },
      getActiveWorksheet: () => null,
      getRowsBatchAsync: async () => [{ index: 0, cells: [{ col: 0, value: 'Revenue' }] }],
      tabs,
      activeTabIndex: 0,
      setActiveTabIndex: () => {},
      zoomScale,
      canZoomIn: true,
      canZoomOut: false,
      zoomIn: () => {
        zoomScale += 10;
      },
      zoomOut: () => {
        zoomScale -= 10;
      },
      isLoading: false,
      error: null,
    };
    worksheet.mockReturnValue(baseController);

    await act(async () =>
      root.render(
        withTestI18n(
          <SessionFileXlsxRenderer buffer={new ArrayBuffer(8)} path="financials.xlsx" />,
          testI18n
        )
      )
    );

    const toolbar = container.querySelector('[data-document-toolbar]')!;
    expect(toolbar).not.toBeNull();
    expect(toolbar.firstElementChild?.textContent).toBe('3 sheets');
    expect(toolbar.querySelector('[aria-label="Zoom level"]')?.textContent).toBe('100%');

    const zoomOutButton = toolbar.querySelector<HTMLButtonElement>(
      'button[aria-label="Zoom out"]'
    )!;
    const zoomInButton = toolbar.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    const copyButton = toolbar.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy selection"]'
    )!;
    expect(zoomOutButton.disabled).toBe(true);
    expect(zoomInButton.disabled).toBe(false);
    expect(toolbar.querySelector('[role="status"]')).toBeNull();

    await act(async () => zoomInButton.click());
    expect(zoomScale).toBe(110);

    const sheetBar = container.querySelector('[data-xlsx-sheet-bar]')!;
    expect(sheetBar).not.toBeNull();
    expect(Array.from(sheetBar.querySelectorAll('[role="tab"]'), (tab) => tab.textContent)).toEqual(
      ['Revenue', 'Expenses', 'Summary']
    );

    await act(async () => {
      copyButton.click();
      await written.promise;
    });
    expect(toolbar.querySelector('[role="status"]')?.textContent).toBe('Selection copied');

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(toolbar.querySelector('[role="status"]')).toBeNull();

    worksheet.mockReturnValue({ ...baseController, isLoading: true });
    await act(async () =>
      root.render(
        withTestI18n(
          <SessionFileXlsxRenderer buffer={new ArrayBuffer(8)} path="financials.xlsx" />,
          testI18n
        )
      )
    );
    expect(container.querySelector('[data-xlsx-sheet-bar]')).toBeNull();
  });
});

describe('media preview lifecycle', () => {
  let container: HTMLDivElement;
  let root: Root;
  const blobs = new Map<string, Blob>();
  let sequence = 0;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL(blob: Blob) {
          const url = `blob:video-${++sequence}`;
          blobs.set(url, blob);
          return url;
        }
        static revokeObjectURL(url: string) {
          blobs.delete(url);
        }
      }
    );
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(
      function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { configurable: true, value: true });
      }
    );
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    expect(blobs.size).toBe(0);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('plays only the supplied audio range on demand and releases its source on hide', async () => {
    const bytes = Uint8Array.of(0, 1, 2, 3, 4).subarray(1, 4);
    const render = async (active: boolean) => {
      await act(async () =>
        root.render(
          withTestI18n(
            createElement(SessionFileBinaryPreview, { path: 'track.M4A', bytes, active }),
            testI18n
          )
        )
      );
    };
    await render(true);
    const audio = container.querySelector('audio')!;
    expect(audio.controls).toBe(true);
    expect(audio.autoplay).toBe(false);
    expect(blobs.get(audio.src)).toMatchObject({ type: 'audio/mp4', size: 3 });
    Object.defineProperty(audio, 'paused', { configurable: true, value: false });
    await render(false);
    expect(audio.paused).toBe(true);
    expect(audio.hasAttribute('src')).toBe(false);
    expect(blobs.size).toBe(0);
    await render(true);
    await act(async () => {
      container.querySelector('audio')!.dispatchEvent(new Event('error'));
    });
    expect(container.querySelector('audio')).toBeNull();
    expect(container.textContent).toContain('Binary file');
  });

  it('renders audio basename card, matches theme colorScheme, and falls back with file actions on error', async () => {
    let copied = false;
    const renderWithTheme = async (theme: 'light' | 'dark', url: string) => {
      localStorage.setItem('test-audio-theme', theme);
      await act(async () =>
        root.render(
          withTestI18n(
            createElement(
              ThemeProvider,
              { key: theme, defaultTheme: theme, storageKey: 'test-audio-theme' },
              createElement(SessionFileBinaryPreview, {
                path: 'assets/audio/recording.wav',
                url,
                fileActions: {
                  onCopyPath: () => {
                    copied = true;
                  },
                },
              })
            ),
            testI18n
          )
        )
      );
    };

    const previousRootClassName = document.documentElement.className;
    const previousRootColorScheme = document.documentElement.style.colorScheme;
    try {
      await renderWithTheme('light', 'blob:audio-first');
      const lightAudio = container.querySelector('audio')!;
      expect(lightAudio.getAttribute('aria-label')).toBe('assets/audio/recording.wav');
      const fileNameLabel = container.querySelector('[title="recording.wav"]');
      expect(fileNameLabel?.textContent).toBe('recording.wav');
      const lightClassName = lightAudio.className;

      await renderWithTheme('dark', 'blob:audio-first');
      const darkAudio = container.querySelector('audio')!;
      expect(darkAudio.className).not.toBe(lightClassName);

      await act(async () => {
        darkAudio.dispatchEvent(new Event('error'));
      });
      expect(container.querySelector('audio')).toBeNull();
      expect(darkAudio.hasAttribute('src')).toBe(false);
      expect(container.textContent).toContain('Binary file');
      const copyButton = Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Copy file path')
      );
      expect(copyButton).toBeDefined();
      await act(async () => {
        copyButton!.click();
      });
      expect(copied).toBe(true);

      await renderWithTheme('dark', 'blob:audio-second');
      expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:audio-second');
    } finally {
      localStorage.removeItem('test-audio-theme');
      document.documentElement.className = previousRootClassName;
      document.documentElement.style.colorScheme = previousRootColorScheme;
    }
  });

  it('uses complete WebM bytes and disposes the player when hidden or replaced', async () => {
    const bytes = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3);
    const render = async (path: string, active = true) => {
      await act(async () =>
        root.render(
          withTestI18n(createElement(SessionFileBinaryPreview, { path, bytes, active }), testI18n)
        )
      );
    };
    await render('clip.WEBM');
    const video = container.querySelector('video')!;
    expect(video).not.toBeNull();
    expect(video.controls).toBe(false);
    expect(video.playsInline).toBe(true);
    expect(video.autoplay).toBe(false);
    expect(container.querySelector('button[aria-label="Play"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="Seek"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Mute"]')).not.toBeNull();
    expect(blobs.get(video.src)).toMatchObject({ type: 'video/webm', size: bytes.length });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    await render('clip.WEBM', false);
    expect(container.querySelector('video')).toBeNull();
    expect(video.paused).toBe(true);
    expect(video.hasAttribute('src')).toBe(false);
    expect(blobs.size).toBe(0);

    await render('clip.WEBM');
    const resumed = container.querySelector('video')!;
    expect(resumed).not.toBe(video);
    expect(resumed.autoplay).toBe(false);
    const oldUrl = resumed.src;
    await render('next.mp4');
    expect(blobs.has(oldUrl)).toBe(false);
    expect(blobs.get(container.querySelector('video')!.src)?.type).toBe('video/mp4');
  });

  it('shows file actions on decode failure and resets the error for a replacement source', async () => {
    let copied = false;
    let shared = false;
    const render = async (url: string) => {
      await act(async () =>
        root.render(
          withTestI18n(
            createElement(SessionFileBinaryPreview, {
              path: 'clip.webm',
              url,
              fileActions: {
                onCopyPath: () => {
                  copied = true;
                },
                onShare: () => {
                  shared = true;
                },
              },
            }),
            testI18n
          )
        )
      );
    };
    await render('blob:authorized-first');
    const failed = container.querySelector('video')!;
    await act(async () => failed.dispatchEvent(new Event('error')));
    expect(container.textContent).toContain('Video unavailable');
    expect(container.querySelector('video')).toBeNull();
    expect(failed.hasAttribute('src')).toBe(false);
    const buttons = Array.from(container.querySelectorAll('button'));
    await act(async () => {
      buttons.find((button) => button.textContent?.includes('Copy file path'))!.click();
      buttons.find((button) => button.textContent?.includes('Share file'))!.click();
    });
    expect(copied && shared).toBe(true);
    await render('blob:authorized-second');
    expect(container.textContent).not.toContain('Video unavailable');
    expect(container.querySelector('video')!.getAttribute('src')).toBe('blob:authorized-second');
    expect(blobs.size).toBe(0);
  });

  it('pauses when the app backgrounds and does not resume automatically', async () => {
    await act(async () =>
      root.render(
        withTestI18n(
          createElement(SessionFileBinaryPreview, { path: 'clip.webm', url: 'blob:authorized' }),
          testI18n
        )
      )
    );
    const video = container.querySelector('video')!;
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(video.paused).toBe(true);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(video.paused).toBe(true);
  });
});

describe('PDF preview search and toolbar controls', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    pdfMock.state.eventBus = null;
    pdfMock.state.viewer = null;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses a non-search text input with searchbox role, avoids premature 0/0 while pending, and clears cleanly on Escape', async () => {
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(SessionFilePdfPreview, { bytes: new Uint8Array([1, 2, 3, 4]) }),
          testI18n
        )
      );
    });

    const pageInput = container.querySelector<HTMLInputElement>('input[aria-label="Page number"]')!;
    expect(pageInput).not.toBeNull();
    expect(pageInput.type).toBe('number');
    expect(pageInput.value).toBe('1');

    const section = container.querySelector('section[aria-label="PDF viewer"]')!;
    await act(async () => {
      section.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
      );
    });

    const toolbar = container.querySelector('[data-document-toolbar]')!;
    const findInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Find in document"]'
    )!;
    expect(findInput).not.toBeNull();
    expect(findInput.type).toBe('text');
    expect(findInput.getAttribute('role')).toBe('searchbox');
    expect(toolbar.contains(findInput)).toBe(false);
    expect(document.activeElement).toBe(findInput);

    const setInputValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!;
    await act(async () => {
      setInputValue.call(findInput, 'MissingTerm');
      findInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(pdfMock.state.eventBus!.dispatched.at(-1)).toMatchObject({
      name: 'find',
      payload: { type: 'find', query: 'MissingTerm' },
    });

    // While PDF.js reports PENDING (3), do not flash 0/0.
    await act(async () => {
      pdfMock.state.eventBus!.dispatch('updatefindcontrolstate', {
        state: 3,
        matchesCount: { current: 0, total: 0 },
      });
    });
    expect(container.textContent).not.toContain('0/0');

    // Once PDF.js confirms NOT_FOUND (1), show 0/0.
    await act(async () => {
      pdfMock.state.eventBus!.dispatch('updatefindcontrolstate', {
        state: 1,
        matchesCount: { current: 0, total: 0 },
      });
    });
    expect(container.textContent).toContain('0/0');

    // When matches arrive, show current/total and support Enter / Shift+Enter navigation.
    await act(async () => {
      pdfMock.state.eventBus!.dispatch('updatefindmatchescount', {
        matchesCount: { current: 1, total: 3 },
      });
    });
    expect(container.textContent).toContain('1/3');
    expect(container.textContent).not.toContain('0/0');

    await act(async () => {
      findInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(pdfMock.state.eventBus!.dispatched.at(-1)).toMatchObject({
      name: 'find',
      payload: { type: 'again', query: 'MissingTerm', findPrevious: true },
    });

    // Escape from a control inside the find form closes and clears highlights.
    const closeButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close search"]'
    )!;
    await act(async () => {
      closeButton.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect(container.querySelector('input[aria-label="Find in document"]')).toBeNull();
    expect(pdfMock.state.eventBus!.dispatched.at(-1)).toMatchObject({
      name: 'find',
      payload: { type: 'find', query: '' },
    });
  });

  it('toggles the pages thumbnail sidebar and navigates when a thumbnail is clicked', async () => {
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(SessionFilePdfPreview, { bytes: new Uint8Array([1, 2, 3, 4]) }),
          testI18n
        )
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Pages sidebar"]'
    )!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    const page3Button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Go to page 3"]'
    )!;
    expect(page3Button).not.toBeNull();
    await act(async () => page3Button.click());
    expect(pdfMock.state.viewer!.currentPageNumber).toBe(3);
  });
});

describe('PPTX preview', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    pptxViewerMock.lastProps = null;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('injects theme/full-height overrides, avoids 1 of 0 before load, and supports thumbnails, zoom bounds, and keyboard navigation', async () => {
    const firstBuffer = new ArrayBuffer(8);
    await act(async () =>
      root.render(
        withTestI18n(<SessionFilePptxRenderer buffer={firstBuffer} path="deck.pptx" />, testI18n)
      )
    );

    const styleEl = document.head.querySelector('style[data-lody-style-id="pptx-viewer"]');
    expect(styleEl?.textContent).toContain('[data-lody-pptx-viewer] .rpv-root');
    expect(styleEl?.textContent).toContain('height: 100%');
    expect(styleEl?.textContent).toContain('hsl(var(--secondary))');

    const toolbar = container.querySelector('[data-document-toolbar]')!;
    expect(toolbar.textContent).toContain('—');
    expect(toolbar.textContent).not.toContain('1 of 0');

    const thumbButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Slides sidebar"]'
    )!;
    const zoomOut = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]')!;
    const zoomIn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    expect(thumbButton.disabled).toBe(true);
    expect(zoomOut.disabled).toBe(true);
    expect(zoomIn.disabled).toBe(true);

    await act(async () => {
      pptxViewerMock.lastProps?.onLoad?.({ document: { slides: [{}, {}, {}] } });
    });

    expect(toolbar.textContent).toContain('1 of 3');
    expect(thumbButton.disabled).toBe(false);
    expect(thumbButton.getAttribute('aria-pressed')).toBe('true');

    await act(async () => thumbButton.click());
    expect(thumbButton.getAttribute('aria-pressed')).toBe('false');
    expect(pptxViewerMock.lastProps?.showThumbnails).toBe(false);

    const section = container.querySelector('section[aria-label="PowerPoint viewer"]')!;
    await act(async () => {
      section.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(toolbar.textContent).toContain('2 of 3');

    // Ignore modified arrow keys and arrow keys originating inside form/combobox controls.
    await act(async () => {
      section.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, bubbles: true })
      );
      section.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true })
      );
      const combobox = container.querySelector('[role="combobox"]')!;
      combobox.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(toolbar.textContent).toContain('2 of 3');

    await act(async () => {
      section.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(toolbar.textContent).toContain('1 of 3');

    // Zoom down to 25% and up to 200%, verifying disabled bounds and custom 25% label.
    for (let i = 0; i < 4; i += 1) {
      await act(async () => zoomOut.click());
    }
    expect(pptxViewerMock.lastProps?.zoom).toBe(25);
    expect(zoomOut.disabled).toBe(true);
    expect(zoomIn.disabled).toBe(false);
    expect(toolbar.textContent).toContain('25%');

    for (let i = 0; i < 8; i += 1) {
      await act(async () => zoomIn.click());
    }
    expect(pptxViewerMock.lastProps?.zoom).toBe(200);
    expect(zoomIn.disabled).toBe(true);

    // Replacing buffer resets failure and slide state without stale counts.
    await act(async () => {
      pptxViewerMock.lastProps?.onError?.();
    });
    expect(container.textContent).toContain('Document preview unavailable');

    const secondBuffer = new ArrayBuffer(16);
    await act(async () =>
      root.render(
        withTestI18n(<SessionFilePptxRenderer buffer={secondBuffer} path="deck2.pptx" />, testI18n)
      )
    );
    expect(container.textContent).not.toContain('Document preview unavailable');
    expect(container.querySelector('[data-document-toolbar]')?.textContent).toContain('—');
  });

  it('auto-collapses thumbnails below 560px until the user explicitly toggles them', async () => {
    let observedCallback: (() => void) | null = null;
    class FakeResizeObserver {
      constructor(cb: () => void) {
        observedCallback = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    let width = 420;
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(() => width);

    await act(async () =>
      root.render(
        withTestI18n(
          <SessionFilePptxRenderer buffer={new ArrayBuffer(8)} path="narrow.pptx" />,
          testI18n
        )
      )
    );
    expect(pptxViewerMock.lastProps?.showThumbnails).toBe(false);

    await act(async () => {
      pptxViewerMock.lastProps?.onLoad?.({ document: { slides: [{}, {}] } });
    });

    const thumbButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Slides sidebar"]'
    )!;
    await act(async () => thumbButton.click());
    expect(pptxViewerMock.lastProps?.showThumbnails).toBe(true);

    // Subsequent resize below breakpoint respects explicit user toggle.
    width = 380;
    await act(async () => {
      observedCallback?.();
    });
    expect(pptxViewerMock.lastProps?.showThumbnails).toBe(true);
    widthSpy.mockRestore();
  });
});

describe('CSV preview search and empty state', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders CSV empty state and supports Cmd/Ctrl+F search with settled 0/0 feedback and Escape close', async () => {
    let workerInstance: {
      onmessage: ((event: MessageEvent) => void) | null;
      postMessage: ReturnType<typeof vi.fn>;
      terminate: ReturnType<typeof vi.fn>;
    } | null = null;
    const pendingSearches: string[] = [];
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      postMessage = vi.fn((message: { type: string; query?: string }) => {
        if (message.type === 'parse') {
          this.onmessage?.({
            data: { type: 'parsed', rows: [], truncated: false },
          } as MessageEvent);
        } else if (message.type === 'search') {
          pendingSearches.push(message.query ?? '');
        }
      });
      terminate = vi.fn();
      constructor() {
        workerInstance = this;
      }
    }
    vi.stubGlobal('Worker', FakeWorker);
    vi.useFakeTimers();

    await act(async () =>
      root.render(withTestI18n(<SessionFileCsvPreview text="" path="empty.csv" active />, testI18n))
    );
    await act(async () => {
      vi.runAllTimers();
    });

    expect(workerInstance).not.toBeNull();
    expect(container.textContent).toContain('No rows in this table');

    const section = container.querySelector('section[aria-label="CSV viewer"]')!;
    // Global find-in-files chord must not be hijacked by the CSV viewer.
    await act(async () => {
      section.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'f',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(container.querySelector('input[aria-label="Search cells"]')).toBeNull();

    await act(async () => {
      section.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
      );
    });

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search cells"]')!;
    expect(input).not.toBeNull();
    expect(input.type).toBe('text');
    expect(document.activeElement).toBe(input);

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, 'missing');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // Do not flash 0/0 before the worker settles the search for this query.
    expect(container.textContent).not.toContain('0/0');

    await act(async () => {
      workerInstance?.onmessage?.({
        data: { type: 'matches', query: pendingSearches.at(-1) ?? '', matches: [], total: 0 },
      } as MessageEvent);
    });
    expect(container.textContent).toContain('0/0');

    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect(container.querySelector('input[aria-label="Search cells"]')).toBeNull();
  });

  it('navigates matches with Enter/Shift+Enter and clears match count when query is cleared', async () => {
    let workerInstance: {
      onmessage: ((event: MessageEvent) => void) | null;
      postMessage: ReturnType<typeof vi.fn>;
      terminate: ReturnType<typeof vi.fn>;
    } | null = null;
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      postMessage = vi.fn((message: { type: string; query?: string }) => {
        if (message.type === 'parse') {
          this.onmessage?.({
            data: {
              type: 'parsed',
              rows: [
                ['Region', 'Quarter', 'Revenue'],
                ['North', 'Q1', '125000'],
                ['North East', 'Q2', '98000'],
              ],
              truncated: false,
            },
          } as MessageEvent);
        } else if (message.type === 'search') {
          const matches =
            message.query === 'North'
              ? [
                  { row: 1, col: 0 },
                  { row: 2, col: 0 },
                ]
              : [];
          this.onmessage?.({
            data: {
              type: 'matches',
              query: message.query ?? '',
              matches,
              total: matches.length,
            },
          } as MessageEvent);
        }
      });
      terminate = vi.fn();
      constructor() {
        workerInstance = this;
      }
    }
    vi.stubGlobal('Worker', FakeWorker);
    vi.useFakeTimers();

    await act(async () =>
      root.render(
        withTestI18n(
          <SessionFileCsvPreview
            text={'Region,Quarter,Revenue\nNorth,Q1,125000\nNorth East,Q2,98000\n'}
            path="revenue.csv"
            active
          />,
          testI18n
        )
      )
    );
    await act(async () => {
      vi.runAllTimers();
    });
    expect(workerInstance).not.toBeNull();

    const searchToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search cells"]'
    )!;
    expect(searchToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => searchToggle.click());
    expect(searchToggle.getAttribute('aria-expanded')).toBe('true');
    expect(searchToggle.dataset.variant).toBe('secondary');

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search cells"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, 'North');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('1/2');

    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(container.textContent).toContain('2/2');

    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(container.textContent).toContain('1/2');

    await act(async () => {
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).not.toContain('1/2');
    expect(container.textContent).not.toContain('0/0');
  });
});
