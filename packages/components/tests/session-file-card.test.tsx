// @vitest-environment jsdom
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { JSDOM } from 'jsdom';
import { STATIC_HTML_PREVIEW_PORT, STATIC_HTML_PREVIEW_URL } from '@lody/shared/local-file-preview';
import { localProbeResultAtom } from '../src/atoms/local-probe';
import { SessionChatActionContext } from '../src/components/ai-gui/view';
import { SessionReadonlyContext } from '../src/components/ai-gui/session-readonly-context';
import {
  resolveSessionFileOpenTarget,
  resolveDirectMarkdownFileOpenTarget,
} from '../src/lib/session-file-open-target';
import { Provider, createStore } from 'jotai';
import { authTokenAtom, runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom } from '../src/atoms';
import { LocalAttachmentCard, WorkspaceSessionFileGroup } from '../src/components/ai-gui/view';
import { isMessageContent } from '../src/components/ai-gui/message-content-guards';
import {
  getElectronIpcBridgeOverride,
  setElectronIpcBridgeOverride,
} from '../src/lib/electron-ipc-client';
import { SessionFileAttachmentPane } from '../src/components/ai-gui/session-file-attachment';
import * as fileSaver from '../src/lib/download-file';

// The card's second action exists for exactly one gap: an HTML attachment's
// click opens the RENDERED page, so without it the uploaded source bytes have
// no route at all. Every other previewable file downloads from inside the
// attachment preview and must NOT grow a duplicate control.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerNow, type SessionFilePayload } from '@lody/shared';

import { SessionFileCard } from '../src/components/ai-gui/session-file-card';
import { SESSION_FILE_RETENTION_MS } from '../src/lib/session-file-presentation';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const file = (overrides: Partial<SessionFilePayload> = {}): SessionFilePayload => ({
  type: 'file',
  fileId: 'file-1',
  fileName: 'lody-one-flyer.html',
  mimeType: 'text/html',
  sizeBytes: 16_300,
  sha256: 'a'.repeat(64),
  textPreview: true,
  transport: 'r2',
  uploadedAt: getServerNow(),
  ...overrides,
});

describe('SessionFileCard download action', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  const onPreview = vi.fn();
  const onDownload = vi.fn();

  beforeEach(async () => {
    await initI18n('en');
    onPreview.mockClear();
    onDownload.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  const render = async (props: Partial<Parameters<typeof SessionFileCard>[0]>) => {
    await act(async () => {
      root?.render(
        createElement(SessionFileCard, {
          file: file(),
          onPreview,
          onDownload,
          ...props,
        })
      );
    });
    return container as HTMLDivElement;
  };

  const downloadButton = (view: HTMLElement) =>
    view.querySelector<HTMLButtonElement>('button[aria-label="Download file"]');

  it('offers preview and download side by side on an HTML attachment', async () => {
    const view = await render({});

    const preview = view.querySelector<HTMLButtonElement>(
      'button[aria-label="lody-one-flyer.html"]'
    );
    expect(preview).not.toBeNull();
    expect(downloadButton(view)).not.toBeNull();

    await act(async () => {
      preview?.click();
    });
    expect(onPreview).toHaveBeenCalledTimes(1);
    expect(onDownload).not.toHaveBeenCalled();

    await act(async () => {
      downloadButton(view)?.click();
    });
    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(onDownload).toHaveBeenCalledWith(expect.objectContaining({ fileId: 'file-1' }));
    // Downloading the source must not also open the preview it exists to avoid.
    expect(onPreview).toHaveBeenCalledTimes(1);
  });

  it('keeps a published attachment available independently of source retention', async () => {
    const published = file({ uploadedAt: 0 });
    const view = await render({ file: published, retention: 'publication' });
    const preview = view.querySelector<HTMLButtonElement>(
      'button[aria-label="lody-one-flyer.html"]'
    );
    expect(preview?.disabled).toBe(false);
    await act(async () => {
      preview?.click();
    });
    expect(onPreview).toHaveBeenCalledWith(published);
    expect(view.textContent).not.toContain('expired');
  });

  it('does not duplicate the control on a previewable file whose preview downloads', async () => {
    const view = await render({
      file: file({ fileName: 'README.md', mimeType: 'text/markdown' }),
    });

    expect(downloadButton(view)).toBeNull();
    const preview = view.querySelector<HTMLButtonElement>('button[aria-label="README.md"]');
    await act(async () => {
      preview?.click();
    });
    expect(onPreview).toHaveBeenCalledTimes(1);
  });

  it('keeps download as the card itself when the file has no preview', async () => {
    const view = await render({
      file: file({ fileName: 'mockups.zip', mimeType: 'application/zip', textPreview: false }),
    });

    expect(downloadButton(view)).toBeNull();
    await act(async () => {
      view.querySelector<HTMLButtonElement>('button[aria-label="mockups.zip"]')?.click();
    });
    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(onPreview).not.toHaveBeenCalled();
  });

  it('offers no download for bytes the client cannot fetch', async () => {
    const pending = await render({
      file: file({ transport: 'local', machineId: 'machine-abc' }),
    });
    expect(downloadButton(pending)).toBeNull();
    expect(
      pending.querySelector<HTMLButtonElement>('button[aria-label="lody-one-flyer.html"]')?.disabled
    ).toBe(true);

    const expired = await render({
      file: file({ uploadedAt: getServerNow() - SESSION_FILE_RETENTION_MS - 1000 }),
    });
    expect(downloadButton(expired)).toBeNull();
  });

  const statusLine = (view: HTMLElement) =>
    view.querySelector('button[aria-label]')?.querySelector('[title]')?.textContent;
});

it('downloads a remote local attachment only after clicking its card', async () => {
  await initI18n('en');
  const store = createStore();
  store.set(currentWorkspaceIdAtom, 'workspace' as never);
  const finish = Promise.withResolvers<import('@lody/shared').FileDownloadResponse>();
  let requested = false;
  let saved: Uint8Array | undefined;
  const save = vi.spyOn(fileSaver, 'saveBytesAsFile').mockImplementation(async (_name, bytes) => {
    saved = bytes;
    return { saved: true };
  });
  store.set(runtimeAtom, {
    requestFileDownloadChunk: async () => {
      requested = true;
      return finish.promise;
    },
  } as unknown as WorkspaceRuntime);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(
          Provider,
          { store },
          createElement(LocalAttachmentCard, {
            sessionId: 'session' as never,
            attachment: {
              type: 'local_attachment',
              path: '/synthetic/input.txt',
              machineId: 'remote',
              kind: 'file',
              fileName: 'input.txt',
              mimeType: 'text/plain',
              sizeBytes: 5,
            },
          })
        )
      )
    );
    expect(container.textContent).toContain('Download from original computer');
    expect(requested).toBe(false);
    await act(async () => (container.querySelector('button') as HTMLButtonElement).click());
    expect(container.textContent).toContain('Downloading from original computer');
    expect(saved).toBeUndefined();
    await act(async () =>
      finish.resolve({
        status: 'ok',
        path: 'input.txt',
        offset: 0,
        revision: 'a'.repeat(64),
        sizeBytes: 5,
        data: btoa('hello'),
      })
    );
    expect(Array.from(saved ?? [])).toEqual([104, 101, 108, 108, 111]);
    expect(container.textContent).not.toContain('Downloading from original computer');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    save.mockRestore();
  }
});

it('finishes a remote download whose path is resolved on click', async () => {
  await initI18n('en');
  const previousOverride = getElectronIpcBridgeOverride();
  const redacted = {
    type: 'local_attachment' as const,
    path: '',
    machineId: 'remote',
    kind: 'file' as const,
    fileName: 'input.txt',
    mimeType: 'text/plain',
    sizeBytes: 5,
  };
  setElectronIpcBridgeOverride({
    nativeWorkspaceMeta: true,
    invoke: async () => ({
      status: 'ok',
      attachment: { ...redacted, path: '/synthetic/input.txt' },
    }),
  });
  const finish = Promise.withResolvers<import('@lody/shared').FileDownloadResponse>();
  let saved: Uint8Array | undefined;
  const save = vi.spyOn(fileSaver, 'saveBytesAsFile').mockImplementation(async (_name, bytes) => {
    saved = bytes;
    return { saved: true };
  });
  const store = createStore();
  store.set(currentWorkspaceIdAtom, 'workspace' as never);
  store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
  store.set(runtimeAtom, {
    requestFileDownloadChunk: async () => finish.promise,
  } as unknown as WorkspaceRuntime);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(
          Provider,
          { store },
          createElement(LocalAttachmentCard, {
            sessionId: 'session' as never,
            messageId: 'u-1',
            itemIndex: 0,
            attachment: redacted,
          })
        )
      )
    );
    await act(async () => (container.querySelector('button') as HTMLButtonElement).click());
    expect(container.textContent).toContain('Downloading from original computer');
    await act(async () =>
      finish.resolve({
        status: 'ok',
        path: 'input.txt',
        offset: 0,
        revision: 'a'.repeat(64),
        sizeBytes: 5,
        data: btoa('hello'),
      })
    );
    expect(Array.from(saved ?? [])).toEqual([104, 101, 108, 108, 111]);
    expect(container.textContent).not.toContain('Downloading from original computer');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    save.mockRestore();
    setElectronIpcBridgeOverride(previousOverride);
  }
});

it.each(['/tmp/image # 中文.png', '/tmp/question?.txt', '/tmp/file:123', '/tmp/literal%20.txt'])(
  'opens a local attachment with its exact canonical path %s',
  async (filePath) => {
    await initI18n('en');
    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'workspace' as never);
    store.set(localProbeResultAtom, { ok: true, machineId: 'local' });
    let opened: string | undefined;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(
            Provider,
            { store },
            createElement(
              SessionChatActionContext.Provider,
              {
                value: {
                  openLocalFile: (path: string, options?: { pathKind?: 'canonical' }) => {
                    opened = (
                      options?.pathKind === 'canonical'
                        ? resolveSessionFileOpenTarget({ rawPath: path, pathKind: 'canonical' })
                        : resolveDirectMarkdownFileOpenTarget(path)
                    )?.filePath;
                  },
                },
              },
              createElement(LocalAttachmentCard, {
                sessionId: 'session' as never,
                attachment: {
                  type: 'local_attachment',
                  path: filePath,
                  machineId: 'local',
                  kind: 'file',
                  fileName: 'attachment',
                  mimeType: 'text/plain',
                  sizeBytes: 5,
                },
              })
            )
          )
        )
      );
      const button = container.querySelector('button') as HTMLButtonElement;
      expect(button.textContent).toBe('attachment');
      expect(button.querySelector('[title]')).toBeNull();
      expect(button.disabled).toBe(false);
      await act(async () => button.click());
      expect(opened).toBe(filePath);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  }
);

it('omits the local-only subtitle on the original computer while keeping remote unavailability and failure feedback', async () => {
  await initI18n('zh_CN');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    const localStore = createStore();
    localStore.set(currentWorkspaceIdAtom, 'workspace' as never);
    localStore.set(localProbeResultAtom, { ok: true, machineId: 'local' });
    let openedPath: string | undefined;
    await act(async () =>
      root.render(
        createElement(
          Provider,
          { store: localStore },
          createElement(
            SessionChatActionContext.Provider,
            {
              value: {
                openLocalFile: (path: string) => {
                  openedPath = path;
                },
              },
            },
            createElement(LocalAttachmentCard, {
              sessionId: 'session' as never,
              attachment: {
                type: 'local_attachment',
                path: '/synthetic/pasted-text.txt',
                machineId: 'local',
                kind: 'file',
                fileName: 'pasted-text.txt',
                mimeType: 'text/plain',
                sizeBytes: 12,
              },
            })
          )
        )
      )
    );
    const localButton = container.querySelector('button') as HTMLButtonElement;
    expect(localButton.textContent).toBe('pasted-text.txt');
    expect(localButton.textContent).not.toContain('仅在原电脑上可用');
    expect(localButton.querySelector('[title]')).toBeNull();
    expect(localButton.disabled).toBe(false);
    await act(async () => localButton.click());
    expect(openedPath).toBe('/synthetic/pasted-text.txt');

    openedPath = undefined;
    await act(async () =>
      root.render(
        createElement(
          Provider,
          { store: localStore },
          createElement(
            SessionReadonlyContext.Provider,
            { value: { renderImage: () => null, renderFiles: () => null } },
            createElement(
              SessionChatActionContext.Provider,
              {
                value: {
                  openLocalFile: (path: string) => {
                    openedPath = path;
                  },
                },
              },
              createElement(LocalAttachmentCard, {
                sessionId: 'session' as never,
                attachment: {
                  type: 'local_attachment',
                  path: '/synthetic/pasted-text.txt',
                  machineId: 'local',
                  kind: 'file',
                  fileName: 'pasted-text.txt',
                  mimeType: 'text/plain',
                  sizeBytes: 12,
                },
              })
            )
          )
        )
      )
    );
    const readonlyLocalButton = container.querySelector('button') as HTMLButtonElement;
    expect(readonlyLocalButton.textContent).toBe('pasted-text.txt');
    expect(readonlyLocalButton.querySelector('[title]')).toBeNull();
    expect(readonlyLocalButton.disabled).toBe(true);
    await act(async () => readonlyLocalButton.click());
    expect(openedPath).toBeUndefined();

    let remoteDownloadRequested = false;
    const remoteStore = createStore();
    remoteStore.set(currentWorkspaceIdAtom, 'workspace' as never);
    remoteStore.set(runtimeAtom, {
      requestFileDownloadChunk: async () => {
        remoteDownloadRequested = true;
        return { status: 'error', code: 'machine_offline' };
      },
    } as unknown as WorkspaceRuntime);
    await act(async () =>
      root.render(
        createElement(
          Provider,
          { store: remoteStore },
          createElement(
            SessionReadonlyContext.Provider,
            { value: { renderImage: () => null, renderFiles: () => null } },
            createElement(LocalAttachmentCard, {
              sessionId: 'session' as never,
              attachment: {
                type: 'local_attachment',
                path: '/synthetic/pasted-text.txt',
                machineId: 'origin-machine',
                kind: 'file',
                fileName: 'pasted-text.txt',
                mimeType: 'text/plain',
                sizeBytes: 12,
              },
            })
          )
        )
      )
    );
    const readonlyRemoteButton = container.querySelector('button') as HTMLButtonElement;
    expect(readonlyRemoteButton.disabled).toBe(true);
    expect(readonlyRemoteButton.textContent).toContain('pasted-text.txt');
    expect(readonlyRemoteButton.textContent).toContain('仅在原电脑上可用');
    expect(readonlyRemoteButton.querySelector('svg')).toBeNull();
    await act(async () => readonlyRemoteButton.click());
    expect(remoteDownloadRequested).toBe(false);

    await act(async () =>
      root.render(
        createElement(
          Provider,
          { store: remoteStore },
          createElement(LocalAttachmentCard, {
            sessionId: 'session' as never,
            attachment: {
              type: 'local_attachment',
              path: '/synthetic/pasted-text.txt',
              machineId: 'origin-machine',
              kind: 'file',
              fileName: 'pasted-text.txt',
              mimeType: 'text/plain',
              sizeBytes: 12,
            },
          })
        )
      )
    );
    const remoteButton = container.querySelector('button') as HTMLButtonElement;
    expect(remoteButton.disabled).toBe(false);
    expect(remoteButton.textContent).toContain('从原电脑下载');
    expect(remoteButton.querySelector('svg')).not.toBeNull();
    await act(async () => remoteButton.click());
    expect(remoteDownloadRequested).toBe(true);
    expect(remoteButton.textContent).toContain('无法下载，请确认原电脑在线且文件仍然存在。');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

describe('attachment preview routing', () => {
  const markdown = file({ fileName: 'notes.md', mimeType: 'text/markdown' });
  let container: HTMLDivElement;
  let root: Root;

  const mount = async (element: ReturnType<typeof createElement>) => {
    await initI18n('en');
    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'workspace' as never);
    store.set(authTokenAtom, 'token');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const render = (content: ReturnType<typeof createElement>) =>
      act(async () => root.render(createElement(Provider, { store }, content)));
    await render(element);
    return render;
  };

  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('# Synthetic notes\n\nbody text', { status: 206 })
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('opens a desktop attachment in the side panel instead of a dialog', async () => {
    const opened: Array<[string, string]> = [];
    await mount(
      createElement(
        SessionChatActionContext.Provider,
        {
          value: {
            openFileAttachment: (target: SessionFilePayload, sessionId: string) => {
              opened.push([target.fileName, sessionId]);
              return true;
            },
          },
        },
        createElement(WorkspaceSessionFileGroup, {
          files: [markdown],
          sessionId: 'session' as never,
        })
      )
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="notes.md"]')?.click()
    );
    expect(opened).toEqual([['notes.md', 'session']]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('keeps the modal preview where the host has no side panel', async () => {
    await mount(
      createElement(WorkspaceSessionFileGroup, {
        files: [markdown],
        sessionId: 'session' as never,
      })
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="notes.md"]')?.click()
    );
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('notes.md');
    expect(dialog?.textContent).toContain('Synthetic notes');
  });

  it('fills a side-panel tab with the fetched text and its file actions, without a close', async () => {
    await mount(
      createElement(SessionFileAttachmentPane, { file: markdown, sessionId: 'session' as never })
    );
    expect(container.textContent).toContain('notes.md');
    expect(container.textContent).toContain('Synthetic notes');
    expect(container.querySelector('button[aria-label="Download"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Close"]')).toBeNull();
  });

  it('runs complete desktop attachments only in the active, isolated preview', async () => {
    const html = `<form><button>Send</button></form><output></output><script>
      const output = document.querySelector('output');
      output.textContent = 'Ready';
      document.addEventListener('submit', event => {
        event.preventDefault();
        output.textContent = 'Sent';
      });
    </script>`;
    const attachment = file({ sizeBytes: html.length });
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response(html));
    window.__LODY_ELECTRON__ = true;
    const proto = HTMLIFrameElement.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, 'credentialless');
    Object.defineProperty(proto, 'credentialless', { configurable: true, value: false });
    const request = (source: Window, origin = 'null') => {
      const { port1, port2 } = new MessageChannel();
      try {
        window.dispatchEvent(
          new MessageEvent('message', {
            source,
            origin,
            data: { type: STATIC_HTML_PREVIEW_PORT },
            ports: [port2 as unknown as MessagePort],
          })
        );
        return receiveMessageOnPort(port1)?.message;
      } finally {
        port1.close();
        port2.close();
      }
    };
    const pane = (active: boolean) =>
      createElement(SessionFileAttachmentPane, {
        file: attachment,
        sessionId: 'session' as never,
        active,
      });
    try {
      const render = await mount(pane(true));
      const frame = container.querySelector('iframe')!;
      expect(frame.src).toBe(STATIC_HTML_PREVIEW_URL);
      expect(frame.hasAttribute('srcdoc')).toBe(false);
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
      expect(frame.hasAttribute('credentialless')).toBe(true);
      const child = frame.contentWindow!;
      expect(request(window)).toBeUndefined();
      expect(request(child, 'https://unrelated.invalid')).toBeUndefined();
      const content = new JSDOM(request(child), {
        runScripts: 'dangerously',
        pretendToBeVisual: true,
      });
      try {
        const doc = content.window.document;
        expect(doc.querySelector('output')?.textContent).toBe('Ready');
        doc.querySelector('button')!.click();
        expect(doc.querySelector('output')?.textContent).toBe('Sent');
      } finally {
        content.window.close();
      }
      expect(request(child)).toBeUndefined();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')!.click()
      );
      expect(frame.isConnected).toBe(false);
      expect(container.querySelector('pre')?.textContent).toBe(html);
      await act(async () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Preview"]')!.click()
      );
      const fresh = container.querySelector('iframe')!;
      expect(fresh).not.toBe(frame);
      expect(request(child)).toBeUndefined();
      expect(request(fresh.contentWindow!)).toBeTypeOf('string');
      await render(pane(false));
      expect(fresh.isConnected).toBe(false);
      expect(container.querySelector('iframe')).toBeNull();
      await render(pane(true));
      expect(container.querySelector('iframe')?.src).toBe(STATIC_HTML_PREVIEW_URL);
    } finally {
      delete window.__LODY_ELECTRON__;
      if (original) Object.defineProperty(proto, 'credentialless', original);
      else Reflect.deleteProperty(proto, 'credentialless');
    }
  });

  it('shows the load failure with a download fallback in the side-panel tab', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response('', { status: 404 }));
    await mount(
      createElement(SessionFileAttachmentPane, { file: markdown, sessionId: 'session' as never })
    );
    expect(container.textContent).toContain('Could not load preview');
    expect(container.querySelectorAll('button[aria-label="Download"]').length).toBe(1);
  });

  it('opens a video attachment in the desktop right sidebar instead of triggering download', async () => {
    const video = file({
      fileId: 'video-1',
      fileName: 'demo.mp4',
      mimeType: 'video/mp4',
      textPreview: false,
      sizeBytes: 1024,
    });
    const opened: Array<[string, string]> = [];
    await mount(
      createElement(
        SessionChatActionContext.Provider,
        {
          value: {
            openFileAttachment: (target: SessionFilePayload, sessionId: string) => {
              opened.push([target.fileName, sessionId]);
              return true;
            },
          },
        },
        createElement(WorkspaceSessionFileGroup, {
          files: [video],
          sessionId: 'session' as never,
        })
      )
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="demo.mp4"]')?.click()
    );
    expect(opened).toEqual([['demo.mp4', 'session']]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('plays, pauses, seeks, and cleans up a video attachment in the side-panel tab', async () => {
    const videoFile = file({
      fileId: 'video-2',
      fileName: 'walkthrough.webm',
      mimeType: 'video/webm',
      textPreview: false,
      sizeBytes: 64,
    });
    const blobs = new Map<string, Blob>();
    let seq = 0;
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      const url = `blob:attachment-video-${++seq}`;
      blobs.set(url, blob as Blob);
      return url;
    });
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      blobs.delete(url);
    });
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { configurable: true, value: false });
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      });
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'pause')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { configurable: true, value: true });
        this.dispatchEvent(new Event('pause'));
      });
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});

    const fetchCalls: Array<{ url: string; auth: string | null }> = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url: String(input), auth: headers.get('Authorization') });
      return new Response(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3), {
        status: 200,
        headers: { 'Content-Type': 'video/webm', 'Content-Length': '4' },
      });
    });

    await mount(
      createElement(SessionFileAttachmentPane, {
        file: videoFile,
        sessionId: 'session' as never,
        active: true,
      })
    );

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.auth).toBe('Bearer token');
    expect(fetchCalls[0]?.url).not.toContain('token');
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    const videoEl = container.querySelector('video')!;
    expect(videoEl).not.toBeNull();
    expect(videoEl.controls).toBe(false);
    expect(container.querySelector('button[aria-label="Download"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Copy"]')).toBeNull();

    Object.defineProperty(videoEl, 'duration', { configurable: true, value: 20 });
    await act(async () => {
      videoEl.dispatchEvent(new Event('loadedmetadata'));
    });

    const playButton = container.querySelector<HTMLButtonElement>('button[aria-label="Play"]')!;
    expect(playButton).not.toBeNull();
    await act(async () => playButton.click());
    expect(playSpy).toHaveBeenCalledTimes(1);

    const pauseButton = container.querySelector<HTMLButtonElement>('button[aria-label="Pause"]')!;
    expect(pauseButton).not.toBeNull();

    const seekInput = container.querySelector<HTMLInputElement>('input[aria-label="Seek"]')!;
    expect(seekInput.disabled).toBe(false);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(seekInput, '7.5');
      seekInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(videoEl.currentTime).toBe(7.5);
    expect(container.querySelector('[data-testid="video-player-time"]')?.textContent).toBe(
      '0:07 / 0:20'
    );

    await act(async () => pauseButton.click());
    expect(pauseSpy).toHaveBeenCalled();

    const speedTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Playback speed: 1×"]'
    )!;
    expect(speedTrigger).not.toBeNull();
    expect(speedTrigger.textContent).toBe('1×');
    expect(videoEl.playbackRate).toBe(1);
    await act(async () => speedTrigger.click());
    const speedItems = Array.from(document.querySelectorAll('[role="menuitemradio"]'));
    expect(speedItems.map((el) => el.textContent?.trim())).toEqual([
      '0.5×',
      '0.75×',
      '1×',
      '1.25×',
      '1.5×',
      '2×',
    ]);
    const twoX = speedItems.find((el) => el.textContent?.trim() === '2×') as HTMLElement;
    await act(async () => twoX.click());
    expect(videoEl.playbackRate).toBe(2);
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Playback speed: 2×"]')
        ?.textContent
    ).toBe('2×');

    Object.defineProperty(videoEl, 'error', { configurable: true, value: { code: 4 } });
    await act(async () => {
      videoEl.dispatchEvent(new Event('error'));
    });
    expect(container.textContent).toContain('Video unavailable');
    expect(
      container.querySelectorAll('button[aria-label="Download"]').length
    ).toBeGreaterThanOrEqual(1);

    await act(async () => root.unmount());
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(blobs.size).toBe(0);
  });
});

describe('canonical redacted local_attachment', () => {
  it('accepts redacted canonical local_attachment display blocks and rejects malformed ones', () => {
    expect(
      isMessageContent({
        type: 'local_attachment',
        kind: 'file',
        path: '',
        machineId: 'm-local',
        fileName: 'note.txt',
        mimeType: 'text/plain',
        sizeBytes: 12,
      })
    ).toBe(true);
    expect(
      isMessageContent({
        type: 'local_attachment',
        kind: 'image',
        path: '',
        machineId: '',
        fileName: 'shot.png',
        mimeType: 'image/png',
        sizeBytes: 0,
      })
    ).toBe(true);
    expect(
      isMessageContent({
        type: 'local_attachment',
        kind: 'file',
        path: '',
        machineId: 'm-local',
        fileName: '',
        mimeType: 'text/plain',
        sizeBytes: 12,
      })
    ).toBe(false);
    expect(
      isMessageContent({
        type: 'local_attachment',
        kind: 'file',
        path: '',
        machineId: 'm-local',
        fileName: 'note.txt',
        mimeType: 'text/plain',
        sizeBytes: -1,
      })
    ).toBe(false);
    expect(
      isMessageContent({
        type: 'local_attachment',
        kind: 'file',
        path: '',
        machineId: 'm-local',
        fileName: 'note.txt',
        mimeType: 'text/plain',
        sizeBytes: 12,
        extra: 'rejected',
      })
    ).toBe(false);
  });

  it('resolves same-machine redacted image preview and file open through authorized host lookup', async () => {
    const previousOverride = getElectronIpcBridgeOverride();
    const opened: string[] = [];
    const resolvedCalls: unknown[] = [];
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async (channel, input) => {
        if (channel === 'nativeWorkspaceMeta.resolveLocalAttachment') {
          resolvedCalls.push(input);
          const req = input as { fileName?: string; machineId?: string; kind?: string };
          if (req.fileName === 'shot.png') {
            return {
              status: 'ok',
              attachment: {
                type: 'local_attachment',
                kind: 'image',
                machineId: 'm-local',
                path: '/synthetic/shot.png',
                fileName: 'shot.png',
                mimeType: 'image/png',
                sizeBytes: 70,
              },
            };
          }
          if (req.fileName === 'note.txt') {
            return {
              status: 'ok',
              attachment: {
                type: 'local_attachment',
                kind: 'file',
                machineId: 'm-local',
                path: '/synthetic/note.txt',
                fileName: 'note.txt',
                mimeType: 'text/plain',
                sizeBytes: 12,
              },
            };
          }
          return { status: 'unavailable' };
        }
        if (channel === 'machineRpc.previewFile') {
          return {
            status: 'resource',
            kind: 'binary',
            url: 'lody-local-file://synthetic/shot.png',
            mimeType: 'image/png',
          };
        }
        return null;
      },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'ws-1' as never);
    store.set(localProbeResultAtom, { ok: true, machineId: 'm-local' });
    try {
      // Redacted same-machine image resolves on mount and renders inline <img>.
      await act(async () =>
        root.render(
          createElement(
            Provider,
            { store },
            createElement(LocalAttachmentCard, {
              sessionId: 's-1' as never,
              messageId: 'u-1',
              itemIndex: 2,
              attachment: {
                type: 'local_attachment',
                kind: 'image',
                path: '',
                machineId: 'm-local',
                fileName: 'shot.png',
                mimeType: 'image/png',
                sizeBytes: 70,
              },
            })
          )
        )
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const img = container.querySelector('img');
      expect(img).not.toBeNull();
      expect(img?.getAttribute('src')).toBe('lody-local-file://synthetic/shot.png');

      // Redacted same-machine file resolves on click and invokes openLocalFile.
      await act(async () =>
        root.render(
          createElement(
            Provider,
            { store },
            createElement(
              SessionChatActionContext.Provider,
              {
                value: {
                  openLocalFile: (path) => {
                    opened.push(path);
                  },
                },
              },
              createElement(LocalAttachmentCard, {
                sessionId: 's-1' as never,
                messageId: 'u-1',
                itemIndex: 1,
                attachment: {
                  type: 'local_attachment',
                  kind: 'file',
                  path: '',
                  machineId: 'm-local',
                  fileName: 'note.txt',
                  mimeType: 'text/plain',
                  sizeBytes: 12,
                },
              })
            )
          )
        )
      );
      const fileBtn = container.querySelector('button') as HTMLButtonElement;
      expect(fileBtn).not.toBeNull();
      expect(fileBtn.disabled).toBe(false);
      await act(async () => {
        fileBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(opened).toEqual(['/synthetic/note.txt']);
      expect(resolvedCalls.length).toBeGreaterThanOrEqual(2);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      setElectronIpcBridgeOverride(previousOverride);
    }
  });
});
