// @vitest-environment jsdom
import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/components/mentions/mention-session-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSessionMentionItems: () => [],
}));

vi.mock('../src/components/mentions/mention-agent-role-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRoleMentionItems: () => [],
}));

import { Toast } from '@lody/ui';
import { ChatComposer } from '../src/components/chat/chat-composer';
import { initI18n } from '../src/i18n';
import { toastManager } from '../src/lib/toast';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('ChatComposer focusOnContainerClick', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }))
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it('does not steal focus from an embedded input', async () => {
    const promptRef = createRef<HTMLTextAreaElement>();
    const customInputRef = createRef<HTMLInputElement>();

    await act(async () => {
      root.render(
        createElement(ChatComposer, {
          promptRef,
          promptValue: '',
          onPromptChange: () => undefined,
          focusOnContainerClick: true,
          footerSelector: createElement('input', {
            ref: customInputRef,
            'aria-label': 'custom-input',
          }),
        })
      );
    });

    const input = customInputRef.current;
    expect(input).not.toBeNull();

    await act(async () => {
      input?.focus();
      input?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(document.activeElement).toBe(input);
    expect(document.activeElement).not.toBe(promptRef.current);
  });
});

describe('ChatComposer image attachment peek', () => {
  let root: Root;
  let container: HTMLDivElement;

  const drainFrames = () =>
    act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

  const peekImage = () => document.body.querySelector<HTMLImageElement>('img[alt="Image preview"]');

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(ChatComposer, {
          promptValue: '',
          onPromptChange: () => undefined,
          imageItems: [
            {
              id: 'image-1',
              name: 'mockup.png',
              previewUrl: 'blob:mockup',
              status: 'uploaded',
              progress: 100,
            },
          ],
        })
      );
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('opens a non-modal card beside the thumbnail and closes it on Escape', async () => {
    const thumbnail = container.querySelector<HTMLButtonElement>('button[aria-label="mockup.png"]');
    expect(thumbnail).not.toBeNull();
    expect(peekImage()).toBeNull();

    await act(async () => {
      thumbnail!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await drainFrames();

    const image = peekImage();
    expect(image?.getAttribute('src')).toBe('blob:mockup');
    expect(thumbnail!.getAttribute('aria-expanded')).toBe('true');
    // A peek, not a lightbox: nothing modal covers the draft.
    expect(document.body.querySelector('[aria-modal="true"]')).toBeNull();
    expect(image!.parentElement?.textContent).toContain('mockup.png');

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      );
    });
    await drainFrames();

    expect(thumbnail!.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('ChatComposer draft attachments', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('renders a single pending-upload label for draft file and image cards', async () => {
    const onFileRemove = vi.fn();
    const onFileRetry = vi.fn();

    await act(async () => {
      root.render(
        createElement(ChatComposer, {
          promptValue: '',
          onPromptChange: () => undefined,
          imageItems: [
            {
              id: 'img-draft',
              name: 'mockup.png',
              previewUrl: 'blob:mockup',
              status: 'draft',
              progress: 0,
            },
          ],
          fileItems: [
            {
              id: 'file-draft',
              name: '6e75228a05aac516.mp4',
              sizeLabel: '12.4 MB',
              status: 'draft',
              progress: 0,
            },
            {
              id: 'file-failed',
              name: 'broken.zip',
              sizeLabel: '4.0 MB',
              status: 'failed',
              progress: 0,
              error: 'Upload failed',
            },
          ],
          onFileRemove,
          onFileRetry,
        })
      );
    });

    const draftMatches = (container.textContent ?? '').match(/Waiting to upload/g) ?? [];
    // One for the draft image card, one for the draft file card — never duplicated.
    expect(draftMatches).toHaveLength(2);

    const draftCard = container.querySelector<HTMLDivElement>('[title="6e75228a05aac516.mp4"]');
    expect(draftCard).not.toBeNull();
    expect(draftCard?.textContent).toContain('6e75228a05aac516.mp4');
    expect(draftCard?.textContent).toContain('MP4 · Waiting to upload');

    const removeButton = draftCard?.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove attachment"]'
    );
    expect(removeButton).not.toBeNull();
    await act(async () => {
      removeButton?.click();
    });
    expect(onFileRemove).toHaveBeenCalledWith('file-draft');

    const retryButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Retry upload"]'
    );
    expect(retryButton).not.toBeNull();
    await act(async () => {
      retryButton?.click();
    });
    expect(onFileRetry).toHaveBeenCalledWith('file-failed');
  });
});

describe('ChatComposer desktop file drop', () => {
  let root: Root;
  let container: HTMLDivElement;
  const invoked: string[] = [];

  beforeEach(async () => {
    await initI18n('en');
    invoked.length = 0;
    Object.assign(window, {
      __LODY_ELECTRON__: true,
      __LODY_PLATFORM__: { os: 'darwin' },
      ipc: {
        invoke: async (channel: string) => {
          invoked.push(channel);
          return { opened: true };
        },
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      toastManager.close();
      root.unmount();
    });
    container.remove();
    for (const key of ['__LODY_ELECTRON__', '__LODY_PLATFORM__', 'ipc'])
      Reflect.deleteProperty(window, key);
  });

  it('attaches the readable files and explains the ones macOS refused, with a settings shortcut', async () => {
    const readable = new File(['png'], 'desktop.png', { type: 'image/png' });
    const locked = new File(['bytes'], 'wecom.pdf', { type: 'application/pdf' });
    Object.defineProperty(locked, 'slice', {
      value: () => ({
        arrayBuffer: () => Promise.reject(new DOMException('read denied', 'NotReadableError')),
      }),
    });
    let dropped!: (files: File[]) => void;
    const attached = new Promise<File[]>((resolve) => (dropped = resolve));

    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(ChatComposer, {
            promptValue: '',
            onPromptChange: () => undefined,
            onImageDrop: dropped,
          }),
          createElement(Toast.Provider, { manager: toastManager })
        )
      );
    });
    await act(async () => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: {
          types: ['Files'],
          files: [readable, locked],
          items: [readable, locked].map((file) => ({
            kind: 'file',
            type: file.type,
            getAsFile: () => file,
          })),
        },
      });
      container.querySelector('[data-composer-editor], textarea')!.dispatchEvent(event);
    });

    expect(await attached).toEqual([readable]);
    await act(async () => {});
    expect(document.body.textContent).toContain("Couldn't read wecom.pdf");
    const openSettings = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent === 'Open System Settings'
    );
    await act(async () => openSettings!.click());
    expect(invoked).toEqual(['app.openFilesAndFoldersSettings']);
  });
});
