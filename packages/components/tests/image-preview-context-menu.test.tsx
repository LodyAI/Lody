// @vitest-environment jsdom
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { act, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';

import { Provider, createStore } from 'jotai';
import type { SessionId, WorkspaceId } from '@lody/shared';
import {
  ZoomableImageViewer,
  useImageExportContextMenu,
} from '../src/components/shared/zoomable-image-viewer';
import {
  runImagePreviewContextMenu,
  runTouchImagePreviewAction,
  type ImagePreviewExportBridge,
} from '../src/lib/image-preview-export';
import { initI18n } from '../src/i18n';
import { SubagentRunHistory, WorkspaceUserImageBlock } from '../src/components/ai-gui/view';
import { QueuedImagePreview } from '../src/components/sessions/message-queue/queued-image-preview';
import { SessionFileImagePreview } from '../src/components/sessions/session-file-image-preview';
import type { SubagentTask } from '../src/components/ai-gui/subagent-task-state';
import { SessionReadonlyContext } from '../src/components/ai-gui/session-readonly-context';
import { MessageSelectionContext } from '../src/components/ai-gui/message-selection';
import { createSessionImageGalleryEntry } from '../src/lib/session-image-gallery';
import { currentWorkspaceIdAtom } from '../src/atoms';
import { authTokenAtom } from '../src/atoms/runtime';
import { clearSessionImageCache } from '../src/lib/session-image-cache';

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const PHOTO_SELECTOR_FOR_TEST = 'img.lody-photo-slider-image';
const IMAGE_SRC = 'blob:lody/preview-image';

function createBridge(action: 'copy' | 'save' | null) {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    finished,
    showMenu: vi.fn(async () => {
      if (!action) finish();
      return { action };
    }),
    copyToClipboard: vi.fn(async () => {
      finish();
      return { copied: true };
    }),
    saveAs: vi.fn(async () => {
      finish();
      return { saved: true as const, path: '/tmp/shot.png' };
    }),
  } satisfies ImagePreviewExportBridge & { finished: Promise<void> };
}

function installImageIpc(bridge: ImagePreviewExportBridge) {
  window.ipc = {
    invoke: async (channel, ...args) => {
      const input = args[0];
      if (channel === 'image.showPreviewMenu') return bridge.showMenu(input as never);
      if (channel === 'image.copyToClipboard') return bridge.copyToClipboard(input as never);
      if (channel === 'image.saveAs') return bridge.saveAs(input as never);
      throw new Error(`unexpected invoke ${channel}`);
    },
    on: () => () => {},
    send: () => {},
  };
}

/**
 * The viewer reads bytes back out of the `blob:` URL it is displaying. jsdom
 * resolves neither `blob:` URLs nor `fetch`, and its `Blob` has no
 * `arrayBuffer()`, so this stands in for the browser side of that read.
 */
function stubImageFetch(mimeType: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      expect(input).toBe(IMAGE_SRC);
      return {
        ok: true,
        status: 200,
        blob: async () => ({
          type: mimeType,
          arrayBuffer: async () => PNG_BYTES.slice().buffer,
        }),
      };
    })
  );
}

describe('image preview context menu', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    // jsdom ships no matchMedia, which `useIsMobile` subscribes to.
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    window.__LODY_ELECTRON__ = true;
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    delete window.__LODY_ELECTRON__;
    delete window.ipc;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (HTMLElement.prototype as Partial<HTMLElement>).inert;
  });

  const renderViewer = (onClose: () => void = () => {}, allowExport = true) => {
    function Preview() {
      const [open, setOpen] = useState(true);
      return (
        <ZoomableImageViewer
          open={open}
          allowExport={allowExport}
          onClose={() => {
            setOpen(false);
            onClose();
          }}
          images={[{ key: 'shot', src: IMAGE_SRC, fileName: 'diagram.png' }]}
          index={0}
        />
      );
    }
    root = createRoot(container!);
    act(() => {
      root!.render(<Preview />);
    });
    const photo = document.querySelector<HTMLImageElement>('img.lody-photo-slider-image');
    expect(photo).not.toBeNull();
    return photo!;
  };

  const rightClick = async (photo: HTMLImageElement, finished = Promise.resolve()) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => {
      photo.dispatchEvent(event);
      await finished;
    });
    return event;
  };

  it('suppresses save and copy menus in read-only history', async () => {
    const bridge = createBridge('save');
    installImageIpc(bridge);
    const photo = renderViewer(() => {}, false);
    const event = await rightClick(photo);
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(bridge.saveAs).not.toHaveBeenCalled();
    expect(bridge.copyToClipboard).not.toHaveBeenCalled();
    expect(photo.isConnected).toBe(true);
  });

  it.each([IMAGE_SRC, undefined])(
    'isolates the gallery and restores its opener with source %s',
    async (src) => {
      vi.useFakeTimers();
      // jsdom lacks the browser's inert property and native layout/focus traversal.
      Object.defineProperty(HTMLElement.prototype, 'inert', {
        configurable: true,
        get() {
          return this.hasAttribute('inert');
        },
        set(value: boolean) {
          this.toggleAttribute('inert', value);
        },
      });
      const images = [
        { key: 'one', src },
        { key: 'two', src },
        { key: 'three', src },
      ];
      function Gallery() {
        const [open, setOpen] = useState(false);
        const [index, setIndex] = useState(0);
        return (
          <>
            <button onClick={() => setOpen(true)}>before-vs-after.png</button>
            <button>before.png</button>
            <ZoomableImageViewer
              open={open}
              onClose={() => setOpen(false)}
              images={images}
              index={index}
              onIndexChange={setIndex}
            />
          </>
        );
      }
      root = createRoot(container!);
      act(() => root!.render(<Gallery />));
      const [opener, background] = container!.querySelectorAll('button');
      opener!.focus();
      await act(async () => opener!.click());
      await act(async () => vi.advanceTimersByTimeAsync(20));
      const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
      expect(dialog).not.toBeNull();
      const close = dialog!.querySelector<HTMLButtonElement>(
        'button[aria-label="Close image preview"]'
      )!;
      const next = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Next image"]')!;
      expect(close.tagName).toBe('BUTTON');
      expect(next.tagName).toBe('BUTTON');
      expect(document.activeElement).toBe(close);
      expect(background!.closest('[inert]')).not.toBeNull();
      await act(async () => {
        close.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
        );
      });
      expect(dialog!.textContent).toContain('2 / 3');
      await act(async () => {
        close.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(background!.closest('[inert]')).toBeNull();
      expect(document.activeElement).toBe(opener);
    }
  );

  it('leaves the browser context menu alone without the desktop bridge', async () => {
    // No `window.ipc`: web and older preload builds keep their own menu.
    stubImageFetch('image/png');

    const photo = renderViewer();
    const event = await rightClick(photo);

    expect(event.defaultPrevented).toBe(false);
  });

  function pointer(target: EventTarget, type: string, extra: Record<string, unknown> = {}) {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: 30,
      clientY: 40,
    });
    Object.defineProperties(
      event,
      Object.fromEntries(
        Object.entries({
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          ...extra,
        }).map(([key, value]) => [key, { value }])
      )
    );
    target.dispatchEvent(event);
    return event;
  }

  function touchBytes() {
    delete window.__LODY_ELECTRON__;
    vi.stubGlobal('File', NodeFile);
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      blob: async () => new NodeBlob([PNG_BYTES], { type: 'image/png' }),
    }));
    vi.useFakeTimers();
  }

  it('opens a touch menu for a stationary hold and dismisses it without closing the image', async () => {
    touchBytes();
    const photo = renderViewer();
    act(() => {
      pointer(photo, 'pointerdown');
    });
    await act(async () => vi.advanceTimersByTimeAsync(499));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    act(() => {
      pointer(photo, 'pointerup');
    });
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu).not.toBeNull();
    expect(menu.textContent).toContain('Save Image');
    expect(menu.textContent).toContain('Image copy unavailable');
    expect(menu.textContent).toContain('Sharing unavailable');
    expect(menu.closest('[role="dialog"]')).not.toBeNull();
    // The synthetic click belonging to the hold must not select a menu item.
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => {
      photo.dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    await act(async () => {
      menu.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('keeps failed image preparation visible without enabling export', async () => {
    touchBytes();
    vi.stubGlobal('fetch', async () => {
      throw new Error('Image no longer available');
    });
    const photo = renderViewer();
    act(() => {
      pointer(photo, 'pointerdown');
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const menu = document.querySelector('[role="menu"]')!;
    expect(menu.textContent).toContain('Failed to load image');
    const save = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (item) => item.textContent === 'Save Image'
    )!;
    expect(save.getAttribute('aria-disabled')).toBe('true');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('uses an outside-dismiss shield so the tap cannot reach the image backdrop', async () => {
    touchBytes();
    const photo = renderViewer();
    act(() => {
      pointer(photo, 'pointerdown');
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    act(() => {
      pointer(photo, 'pointerup');
    });
    const shield = document.querySelector('[data-image-menu-dismiss]')!;
    expect(shield).not.toBeNull();
    let event!: MouseEvent;
    act(() => {
      event = pointer(shield, 'pointerdown');
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('cancels a pending hold and an open menu when the current image changes', async () => {
    touchBytes();
    root = createRoot(container!);
    const render = (key: string) =>
      act(() =>
        root!.render(
          <ZoomableImageViewer
            open
            onClose={() => {}}
            index={0}
            images={[{ key, src: IMAGE_SRC, fileName: key + '.png' }]}
          />
        )
      );
    render('first');
    act(() => {
      pointer(document.querySelector(PHOTO_SELECTOR_FOR_TEST)!, 'pointerdown');
    });
    render('second');
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    act(() => {
      pointer(document.querySelector(PHOTO_SELECTOR_FOR_TEST)!, 'pointerdown');
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    render('third');
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('keeps a tap on the zoom surface from closing the viewer', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const photo = renderViewer(onClose);

    await act(async () => {
      photo.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(350);
    });

    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
  });

  it('leaves no open-animation timer behind when a still-loading viewer unmounts', async () => {
    vi.useFakeTimers();
    root = createRoot(container!);
    await act(async () => {
      root!.render(
        <ZoomableImageViewer
          open
          onClose={() => {}}
          images={[{ key: 'loading', src: undefined }]}
          index={0}
        />
      );
    });
    expect(document.querySelector('.PhotoView__PhotoBox')).not.toBeNull();

    act(() => root!.unmount());
    root = undefined;
    // The focus manager returns focus to the opener on the next frame.
    act(() => vi.advanceTimersToNextFrame());

    // A leftover callback fires after jsdom teardown as `window is not defined`.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('exports data: URLs directly without calling fetch (Electron connect-src CSP)', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const dataUrl = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}`;
    const fetchSpy = vi.fn(async () => {
      throw new Error('Electron connect-src CSP forbids fetch(data:)');
    });
    vi.stubGlobal('fetch', fetchSpy);

    const copyBridge = createBridge('copy');
    installImageIpc(copyBridge);
    const copyOutcome = await runImagePreviewContextMenu({
      src: dataUrl,
      items: [{ action: 'copy', label: 'Copy Image' }],
    });
    expect(copyOutcome).toEqual({ kind: 'copied' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(new Uint8Array(copyBridge.copyToClipboard.mock.calls[0]![0].pngBytes)).toEqual(
      PNG_BYTES
    );

    const saveBridge = createBridge('save');
    installImageIpc(saveBridge);
    const saveOutcome = await runImagePreviewContextMenu({
      src: dataUrl,
      items: [{ action: 'save', label: 'Save Image As…' }],
    });
    expect(saveOutcome).toEqual({ kind: 'saved' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(saveBridge.saveAs.mock.calls[0]![0].fileName).toBe('image.png');
    expect(new Uint8Array(saveBridge.saveAs.mock.calls[0]![0].bytes)).toEqual(PNG_BYTES);
  });

  it('right-clicks an inline attachment thumbnail in Electron and resolves original bytes only after action selection', async () => {
    clearSessionImageCache();
    vi.stubGlobal('Blob', NodeBlob);
    const origBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
    const thumbBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
    const blobStore = new Map<string, Blob>();
    let seq = 0;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      const url = `blob:lody/inline-${++seq}`;
      blobStore.set(url, blob as Blob);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      blobStore.delete(url);
    };

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.startsWith('blob:')) {
          const blob = blobStore.get(url)!;
          return { ok: true, status: 200, blob: async () => blob };
        }
        const isThumb = url.includes('/thumbnail');
        const bytes = isThumb ? thumbBytes : origBytes;
        return {
          ok: true,
          status: 200,
          blob: async () => new NodeBlob([bytes], { type: 'image/png' }),
        };
      })
    );

    try {
      const store = createStore();
      store.set(currentWorkspaceIdAtom, 'ws-inline' as WorkspaceId);
      store.set(authTokenAtom, 'tok-inline');
      const entry = createSessionImageGalleryEntry({
        sessionId: 'sess-inline' as SessionId,
        messageId: 'msg-1',
        itemIndex: 0,
        imageIndex: 0,
        image: {
          type: 'image',
          imageId: 'img-1',
          mimeType: 'image/png',
          sizeBytes: origBytes.byteLength,
          fileName: 'capture.png',
        },
      });

      const dismissBridge = createBridge(null);
      installImageIpc(dismissBridge);

      root = createRoot(container!);
      await act(async () => {
        root!.render(
          <Provider store={store}>
            <WorkspaceUserImageBlock entry={entry} variant="thumbnail" />
          </Provider>
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const button = container!.querySelector<HTMLButtonElement>('button')!;
      expect(button).not.toBeNull();
      expect(requestedUrls.some((url) => url.includes('/thumbnail'))).toBe(true);
      expect(requestedUrls.some((url) => !url.includes('/thumbnail') && !url.startsWith('blob:'))).toBe(
        false
      );

      // Dismissing the menu must not fetch original bytes.
      const dismissEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      await act(async () => {
        button.dispatchEvent(dismissEvent);
        await dismissBridge.finished;
      });
      expect(dismissEvent.defaultPrevented).toBe(true);
      expect(requestedUrls.some((url) => !url.includes('/thumbnail') && !url.startsWith('blob:'))).toBe(
        false
      );

      // Picking Save resolves original bytes, not thumbnail bytes.
      const saveBridge = createBridge('save');
      installImageIpc(saveBridge);
      const saveEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      await act(async () => {
        button.dispatchEvent(saveEvent);
        await saveBridge.finished;
      });
      expect(saveEvent.defaultPrevented).toBe(true);
      expect(saveBridge.saveAs.mock.calls[0]![0].fileName).toBe('capture.png');
      expect(new Uint8Array(saveBridge.saveAs.mock.calls[0]![0].bytes)).toEqual(origBytes);
    } finally {
      clearSessionImageCache();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('suppresses inline right-click export in readonly history and passes through on web', async () => {
    const bridge = createBridge('save');
    installImageIpc(bridge);

    function InlineImageHarness({ allowExport }: { allowExport: boolean }) {
      const onContextMenu = useImageExportContextMenu({
        src: IMAGE_SRC,
        fileName: 'inline.png',
        allowExport,
      });
      return <img src={IMAGE_SRC} alt="inline" onContextMenu={onContextMenu} />;
    }

    root = createRoot(container!);
    act(() => root!.render(<InlineImageHarness allowExport={false} />));
    const readonlyImg = container!.querySelector<HTMLImageElement>('img')!;
    const readonlyEvent = await rightClick(readonlyImg);
    expect(readonlyEvent.defaultPrevented).toBe(true);
    expect(bridge.showMenu).not.toHaveBeenCalled();

    delete window.__LODY_ELECTRON__;
    delete window.ipc;
    act(() => root!.render(<InlineImageHarness allowExport />));
    const webImg = container!.querySelector<HTMLImageElement>('img')!;
    const webEvent = await rightClick(webImg);
    expect(webEvent.defaultPrevented).toBe(false);
  });

  it('zooms and exports tool-call image blocks and respects message selection and readonly modes', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const dataBase64 = Buffer.from(PNG_BYTES).toString('base64');
    const fetchSpy = vi.fn(async () => {
      throw new Error('must not fetch data: URL');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const saveBridge = createBridge('save');
    installImageIpc(saveBridge);

    const store = createStore();
    const task: SubagentTask = {
      type: 'subagent_task',
      taskId: 'task-img',
      description: 'Render chart',
      status: 'completed',
      run: {
        snapshot: {
          version: 1,
          runId: 'run-img',
          state: 'completed',
        },
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc-img',
            title: 'Render chart',
            kind: 'other',
            status: 'completed',
            content: [
              {
                type: 'content',
                content: {
                  type: 'image',
                  mimeType: 'image/png',
                  data: dataBase64,
                },
              },
            ],
          },
        ],
      },
    };

    root = createRoot(container!);
    const renderHistory = (
      selection: Parameters<typeof MessageSelectionContext.Provider>[0]['value'] = null,
      readonly: Parameters<typeof SessionReadonlyContext.Provider>[0]['value'] = null
    ) => {
      act(() =>
        root!.render(
          <Provider store={store}>
            <SessionReadonlyContext.Provider value={readonly}>
              <MessageSelectionContext.Provider value={selection}>
                <SubagentRunHistory task={task} fontSize={14} />
              </MessageSelectionContext.Provider>
            </SessionReadonlyContext.Provider>
          </Provider>
        )
      );
    };

    renderHistory();

    // SubagentRunHistory renders the activity group header (expanded by default) followed by the tool card toggle.
    const buttons = [...container!.querySelectorAll<HTMLButtonElement>('button')];
    const toolDisclosure = buttons.find((button) => button.textContent?.includes('Render chart'))!;
    expect(toolDisclosure).toBeDefined();
    await act(async () => toolDisclosure.click());
    const imageTrigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Open image in full screen"]'
    )!;
    expect(imageTrigger).not.toBeNull();

    // Right-clicking exports the data: PNG directly without calling fetch().
    const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => {
      imageTrigger.dispatchEvent(ctxEvent);
      await saveBridge.finished;
    });
    expect(ctxEvent.defaultPrevented).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(new Uint8Array(saveBridge.saveAs.mock.calls[0]![0].bytes)).toEqual(PNG_BYTES);

    // Left-clicking opens ZoomableImageViewer.
    await act(async () => imageTrigger.click());
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();

    // Close viewer and verify MessageSelectionContext blocks zooming & export.
    const close = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Close image preview"]'
    )!;
    await act(async () => close.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const selectionCtx = {
      overlayRef: { current: null },
      ids: new Set<string>(),
      availableIds: new Set(['assistant-tool-img']),
      toggle: vi.fn(),
      begin: vi.fn(),
      extend: vi.fn(),
    };
    const blockedBridge = createBridge('save');
    installImageIpc(blockedBridge);
    renderHistory(selectionCtx, null);
    const selectTrigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Open image in full screen"]'
    )!;
    expect(selectTrigger.hasAttribute('data-message-selection-pass')).toBe(true);
    await act(async () => selectTrigger.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const selectCtxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => {
      selectTrigger.dispatchEvent(selectCtxEvent);
    });
    expect(selectCtxEvent.defaultPrevented).toBe(false);
    expect(blockedBridge.showMenu).not.toHaveBeenCalled();

    // Readonly context suppresses tool-call image export.
    const readonlyBridge = createBridge('save');
    installImageIpc(readonlyBridge);
    renderHistory(null, { renderImage: () => null, renderFiles: () => null });
    const readonlyTrigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Open image in full screen"]'
    )!;
    const roEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => {
      readonlyTrigger.dispatchEvent(roEvent);
    });
    expect(roEvent.defaultPrevented).toBe(true);
    expect(readonlyBridge.showMenu).not.toHaveBeenCalled();
  });

  it('right-clicks a SessionFileImagePreview directly in Electron to save bytes', async () => {
    stubImageFetch('image/png');
    const saveBridge = createBridge('save');
    installImageIpc(saveBridge);
    root = createRoot(container!);
    act(() =>
      root!.render(<SessionFileImagePreview path="assets/mock.png" url={IMAGE_SRC} />)
    );
    const trigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Open image in full screen"]'
    )!;
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => {
      trigger.dispatchEvent(event);
      await saveBridge.finished;
    });
    expect(event.defaultPrevented).toBe(true);
    expect(saveBridge.saveAs.mock.calls[0]![0].fileName).toBe('mock.png');
    expect(new Uint8Array(saveBridge.saveAs.mock.calls[0]![0].bytes)).toEqual(PNG_BYTES);
  });

  it('QueuedImagePreview exports the current image original bytes across transient failures and reuse', async () => {
    clearSessionImageCache();
    const thumbA = new Uint8Array([137, 80, 78, 71, 1, 0, 0, 1]);
    const origA = new Uint8Array([137, 80, 78, 71, 1, 0, 0, 99, 100]);
    const thumbB = new Uint8Array([137, 80, 78, 71, 2, 0, 0, 2]);
    const origB = new Uint8Array([137, 80, 78, 71, 2, 0, 0, 77, 88, 99]);
    const blobStore = new Map<string, Blob>();
    let blobSeq = 0;
    let failFirstOriginalA = true;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      const id = `blob:lody/queued-${++blobSeq}`;
      blobStore.set(id, blob as Blob);
      return id;
    };
    URL.revokeObjectURL = (url: string) => {
      blobStore.delete(url);
    };

    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url.startsWith('blob:')) {
            const blob = blobStore.get(url)!;
            return { ok: true, status: 200, blob: async () => blob } as Response;
          }
          if (url.includes('img-a') && !url.includes('/thumbnail') && failFirstOriginalA) {
            failFirstOriginalA = false;
            return { ok: false, status: 503 } as Response;
          }
          const bytes = url.includes('img-a')
            ? url.includes('/thumbnail')
              ? thumbA
              : origA
            : url.includes('/thumbnail')
              ? thumbB
              : origB;
          const body = new NodeBlob([bytes], { type: 'image/png' }) as unknown as Blob;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'image/png' }),
            blob: async () => body,
            arrayBuffer: async () =>
              bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          } as Response;
        })
      );

      const store = createStore();
      store.set(currentWorkspaceIdAtom, 'ws-queued' as WorkspaceId);
      store.set(authTokenAtom, 'tok-queued');

      const imageA = {
        type: 'image' as const,
        imageId: 'img-a',
        mimeType: 'image/png',
        sizeBytes: origA.byteLength,
        fileName: 'first.png',
      };
      const imageB = {
        type: 'image' as const,
        imageId: 'img-b',
        mimeType: 'image/png',
        sizeBytes: origB.byteLength,
        fileName: 'second.png',
      };

      root = createRoot(container!);
      await act(async () => {
        root!.render(
          <Provider store={store}>
            <QueuedImagePreview sessionId={'sess-queued' as SessionId} image={imageA} />
          </Provider>
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const trigger = container!.querySelector<HTMLButtonElement>('button')!;
      // Open preview once while original fetch fails transiently (falls back to thumbnail in viewer).
      await act(async () => {
        trigger.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const closeBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Close image preview"]'
      );
      if (closeBtn) {
        await act(async () => closeBtn.click());
      }

      // Right-clicking must retry original bytes, not export the fallback thumbnail.
      const saveBridgeA = createBridge('save');
      installImageIpc(saveBridgeA);
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        await saveBridgeA.finished;
      });
      expect(saveBridgeA.saveAs.mock.calls[0]![0].fileName).toBe('first.png');
      expect(new Uint8Array(saveBridgeA.saveAs.mock.calls[0]![0].bytes)).toEqual(origA);

      // Re-rendering the same mounted instance with imageB (as with key={index}) must export imageB, not stale imageA.
      await act(async () => {
        root!.render(
          <Provider store={store}>
            <QueuedImagePreview sessionId={'sess-queued' as SessionId} image={imageB} />
          </Provider>
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const saveBridgeB = createBridge('save');
      installImageIpc(saveBridgeB);
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('button')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        await saveBridgeB.finished;
      });
      expect(saveBridgeB.saveAs.mock.calls[0]![0].fileName).toBe('second.png');
      expect(new Uint8Array(saveBridgeB.saveAs.mock.calls[0]![0].bytes)).toEqual(origB);
    } finally {
      clearSessionImageCache();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});

describe('touch image export', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete window.ipc;
    delete window.__LODY_ELECTRON__;
  });
  const file = () =>
    new NodeFile([PNG_BYTES], 'original.png', { type: 'image/png' }) as unknown as File;

  it('shares the prepared original file synchronously, and preserves cancellation/failure', async () => {
    let shared: File | undefined;
    vi.stubGlobal('navigator', {
      canShare: () => true,
      share: async ({ files }: { files: File[] }) => {
        shared = files[0];
      },
    });
    const original = file();
    const result = runTouchImagePreviewAction('share', IMAGE_SRC, original);
    expect(shared).toBe(original);
    expect(new Uint8Array(await shared!.arrayBuffer())).toEqual(PNG_BYTES);
    expect(await result).toEqual({ kind: 'shared' });
    navigator.share = async () => {
      throw new DOMException('Dismissed', 'AbortError');
    };
    expect(await runTouchImagePreviewAction('share', IMAGE_SRC, original)).toEqual({
      kind: 'dismissed',
    });
    navigator.share = async () => {
      throw new Error('Permission denied');
    };
    expect(await runTouchImagePreviewAction('share', IMAGE_SRC, original)).toEqual({
      kind: 'share-failed',
      error: 'Permission denied',
    });
  });

  it('starts image clipboard write in the click and reports unsupported bitmap copy', async () => {
    let pending: Promise<Blob> | undefined;
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      }
    );
    vi.stubGlobal('navigator', {
      clipboard: {
        write: async (items: { data: Record<string, Promise<Blob>> }[]) => {
          pending = items[0]!.data['image/png'];
          await pending;
        },
      },
    });
    const result = runTouchImagePreviewAction('copy', IMAGE_SRC, file());
    expect(pending).toBeDefined();
    expect(await result).toEqual({ kind: 'copied' });
    expect(new Uint8Array(await (await pending!).arrayBuffer())).toEqual(PNG_BYTES);
    vi.stubGlobal('navigator', {});
    expect(await runTouchImagePreviewAction('copy', IMAGE_SRC, file())).toEqual({
      kind: 'copy-failed',
      error: 'Image clipboard is unavailable',
    });
  });
});
